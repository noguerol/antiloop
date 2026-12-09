/**
 * antiloop — detect reasoning loops and intervene.
 * Hooks: message_end, tool_call, input, turn_end, session_start, session_shutdown,
 *        session_compact, session_compact_failed.
 * Commands: /antiloop [enable|disable|status|config|log|reset|test]
 *
 * Intervention model (v1.5):
 *   warning (level 1) — informational only (notify). Never injects: an injected
 *     message at warning level made models stall on the unexpected message.
 *   force   (level 2) — a REAL user message is steered into the running agent
 *     (pi.sendUserMessage, deliverAs "steer"); pi delivers it right after the
 *     current tool results, immediately before the next LLM call, so it lands at
 *     the exact spot where the model anchors — even a deterministic model stuck
 *     on an identical context tail must respond to it. One steer per episode.
 *     If the model ignores the steer and repeats the same message verbatim
 *     (≥98% similar / identical tool loop) ignoredSteerLimit times, antiloop
 *     hard-stops the run (ctx.abort).
 *   abort   (level 3, opt-in via abortThreshold) — stops the run outright.
 *
 * v1.6 adds the intra-message degenerate detector: a model whose decoder
 * anchors on a token repeats it hundreds of times INSIDE one message / tool
 * call (the real 46 KB bash "lorem ×5145" meltdown). That needs no peer
 * message, so it is caught at message_end — BEFORE the tool calls execute —
 * and degenerate bash commands are additionally blocked in the tool_call
 * hook (blockDegenerateBash). One degenerate turn counts degenerateTurnWeight
 * (2) consecutive points: warning on first sight, force-break steer on the
 * second consecutive meltdown, hard stop shortly after if it keeps repeating.
 *
 * v1.7 adds the intra-message BLOCK detector for the narration-loop class:
 * ONE message that replays whole sentences/phrases ("Let me start by checking
 * the environment…" ×5), which every cross-message detector misses because
 * there is no peer message and the degenerate scan only watches single words.
 * Same message_end timing and strong turn weight; the bash gate refuses a
 * command that is itself a replayed block.
 *
 * v1.11 adds the compaction-livelock guard (issue #3): a session whose every
 * turn is a 1-token "length" stop at the clamp wall after failed compactions
 * repeats NOTHING in text, so it is counted from events/usage numbers instead
 * (src/compact.ts): warn once at 2 consecutive, stop the run at 3.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { loadConfig, saveConfig } from "./config.ts";
import { newCompactState, noteCompactFailed, noteCompactSuccess, noteAssistantMessage, livelockDescription, rearmCompactStop } from "./compact.ts";
import type { AntiloopState, LoopDetection, Runtime, TrackedToolCall } from "./types.ts";

const ICONS = ["", "⚠️", "🛑", "🚨"] as const;
const LEVEL_NAMES = ["", "warning", "force", "abort"] as const;

function newState(): AntiloopState {
	return {
		recentMessages: [],
		detections: [],
		activeTaskStreams: [],
		currentLevel: 0,
		consecutiveDetections: 0,
		inForcedBreak: false,
		totalDetections: 0,
		lastUserMessageTime: 0,
		lastDetectedTurnIndex: -1,
		steerDelivered: false,
		ignoredSteerCount: 0,
		turnSeq: 0,
		compact: newCompactState(),
	};
}

/** Compact pwd: ~-relative when inside $HOME, with trailing separator trimmed. */
function formatCwd(cwd: string): string {
	const home = process.env.HOME;
	if (home && cwd.startsWith(home)) {
		const rel = cwd.slice(home.length).replace(/^[/\\]+/, "");
		return rel ? `~/${rel}` : "~";
	}
	return cwd;
}

export default function antiloopExtension(pi: ExtensionAPI) {
	const config = loadConfig();
	let state = newState();

	/** TUI handle for forcing footer re-renders (set by the footer factory). */
	let activeTui: { requestRender(force?: boolean): void } | undefined;

	/**
	 * True only while antiloop owns the TUI footer: we installed it and pi has
	 * not disposed it since. Required because ctx.ui.setFooter(undefined)
	 * unconditionally restores the BUILT-IN footer — calling it "just in case"
	 * at startup/shutdown silently destroyed another extension's footer
	 * (pi-statusline, issue #1).
	 */
	let footerInstalled = false;

	/**
	 * Status text shown in the footer: "🔄 a:on" / "🔄 a:off" per spec, plus the
	 * live level (⚠️/🛑/🚨) and consecutive count while a detection episode is
	 * active — the README promises the level is visible in the footer.
	 */
	function antiloopStatusText(): string {
		const base = config.enabled ? "🔄 a:on" : "🔄 a:off";
		if (state.currentLevel === 0) return base;
		const count = state.consecutiveDetections > 1 ? ` ×${state.consecutiveDetections}` : "";
		return `${base} ${ICONS[state.currentLevel]}${count}`;
	}

	function updateStatus(ctx: ExtensionContext): void {
		// clear/set ONLY our own key: other extensions' statuses are untouched.
		ctx.ui.setStatus("antiloop", config.hideStatus ? undefined : antiloopStatusText());
		activeTui?.requestRender();
	}

	const rt: Runtime = { config, state, updateStatus, refreshFooter: installFooter };

	/** Toggle enable/disable, persisting config and refreshing the footer. */
	function toggleEnabled(ctx: ExtensionContext): void {
		config.enabled = !config.enabled;
		saveConfig(config);
		ctx.ui.notify(`antiloop: ${config.enabled ? "ON" : "OFF"}`, "info");
		updateStatus(ctx);
	}

	/** Set the escalation level; keeps the derived inForcedBreak flag in sync. */
	function applyLevel(level: 0 | 1 | 2 | 3): void {
		state.currentLevel = level;
		state.inForcedBreak = level >= 2;
	}

	/** The abort level needs a detection outside the thinking (canHardStop);
	 * thinking-only repetition is held at force break. */
	function holdThinkingOnly(level: 0 | 1 | 2 | 3, hardStopAllowed: boolean): 0 | 1 | 2 | 3 {
		return level === 3 && !hardStopAllowed ? 2 : level;
	}

	/** New consecutive count after a detection turn. With abortThreshold set,
	 * thinking-only turns stop one short of it (but still reach
	 * forceBreakThreshold, so the steer is sent), so they alone do not bank the
	 * abort level and cooling down after them takes a bounded number of clean turns. */
	function addPoints(current: number, weight: number, hardStopAllowed: boolean): number {
		if (hardStopAllowed || config.abortThreshold <= 0) return current + weight;
		const cap = Math.max(config.abortThreshold - 1, config.forceBreakThreshold);
		return Math.max(current, Math.min(current + weight, cap));
	}

	/** level from the current consecutive count (lazy import wrapper). */
	async function levelForConsecutive(): Promise<0 | 1 | 2 | 3> {
		const { nextLevel } = await import("./detect.ts");
		return nextLevel(state.consecutiveDetections, config);
	}

	/**
	 * Force break: steer a real user message into the running agent. pi delivers
	 * "steer" messages right after the current tool results and BEFORE the next
	 * LLM call — the model must respond to it, which breaks the identical-context
	 * anchoring that verbatim loops feed on. (before_agent_start injection was
	 * abandoned: it only fires on the NEXT user prompt, never mid-run — the exact
	 * reason antiloop previously failed to cut autonomous tool loops.)
	 */
	function deliverForceBreak(ctx: ExtensionContext, detections: LoopDetection[]): void {
		const detail = detections[0]?.description ?? "repeated message/tool calls";
		try {
			pi.sendUserMessage(
				`[antiloop] 🛑 Force break — loop detected (${detail}; ${state.consecutiveDetections} consecutive).\n` +
					"Stop repeating previous text, reasoning and tool calls, and change approach now.\n" +
					"If you cannot make progress with a different approach, do NOT call more tools — " +
					"reply to the user briefly: what you tried, what is blocking you, and what you need.",
				{ deliverAs: "steer" },
			);
			state.steerDelivered = true;
			if (config.notifyOnDetection) {
				ctx.ui.notify(`antiloop: force break — ${detail} (break message sent to the model)`, "error");
			}
		} catch (err) {
			// Steer could not be queued (edge: run ended between detection and queue).
			// Stay armed so the next steerable turn delivers the break.
			state.steerDelivered = false;
			if (config.notifyOnDetection) {
				ctx.ui.notify(
					`antiloop: force break — ${detail} (could not inject: ${err instanceof Error ? err.message : String(err)})`,
					"error",
				);
			}
		}
	}

	/**
	 * Hard stop: abort the current agent run (fire-and-forget — never awaited, so
	 * the turn_end handler cannot deadlock on waitForIdle) and tell the user.
	 */
	function hardStop(ctx: ExtensionContext, text: string): void {
		try {
			ctx.abort();
		} catch {
			// abort must never throw out of a hook.
		}
		if (config.notifyOnDetection) {
			ctx.ui.notify(text, "error");
		}
	}

	// ------------------------------------------------------------------
	// Interactive footer (TUI). Replaces the built-in footer with a line
	// per spec — "🔄 antiloop(on|off)" — plus live detection info, a
	// keyboard toggle (esc+a by default, configurable/off), and the
	// built-in footer's useful data (pwd, branch, ctx %, model) preserved.
	//
	// Ownership rule: a footer is only ever removed when antiloop installed
	// it. Handing `undefined` to ctx.ui.setFooter restores pi's built-in
	// footer and discards whatever another extension had installed — the
	// exact regression reported in issue #1 (@narumitw/pi-statusline).
	// ------------------------------------------------------------------

	/** Drop the custom footer, but only if it is ours. */
	function uninstallFooter(ctx: ExtensionContext): void {
		const owned = footerInstalled;
		footerInstalled = false;
		activeTui = undefined;
		if (owned) ctx.ui.setFooter(undefined);
	}

	function installFooter(ctx: ExtensionContext): void {
		if (config.hideStatus || !config.interactiveFooter || ctx.mode !== "tui") {
			uninstallFooter(ctx);
			return;
		}
		ctx.ui.setFooter((tui, theme, footerData) => {
			activeTui = tui;

			let pendingEsc = false;
			const shortcut = config.toggleShortcut;
			const unsubInput =
				shortcut === "off"
					? undefined
					: ctx.ui.onTerminalInput?.((data: string) => {
							if (config.toggleShortcut === "off") return undefined;
							// Only honor the toggle while idle. ESC is also pi's interrupt key:
							// an 'a' typed right after cancelling a stuck run is almost always
							// normal typing, not a toggle — arming while the agent runs caused
							// accidental silent toggles to OFF mid-session.
							if (!ctx.isIdle()) {
								pendingEsc = false;
								return undefined;
							}
							if (data === "\x1b") {
								pendingEsc = true;
								return undefined;
							}
							if (pendingEsc) {
								pendingEsc = false;
								if (data === "a") {
									toggleEnabled(ctx);
								}
								return undefined;
							}
							return undefined;
					  });

			return {
				dispose() {
					unsubInput?.();
					if (activeTui === tui) activeTui = undefined;
					// pi disposes a custom footer when it is replaced (another
					// extension's setFooter) or restored: we no longer own it, so a
					// later shutdown must not clear the replacement.
					footerInstalled = false;
				},
				invalidate() {},
				render(width: number): string[] {
					const lines: string[] = [];

					const status = antiloopStatusText();
					const colored = config.enabled ? theme.fg("accent", status) : theme.fg("dim", status);
					const hint =
						config.toggleShortcut !== "off"
							? theme.fg("dim", `  [${config.toggleShortcut}] toggle`)
							: theme.fg("dim", "  [/antiloop] toggle");
					lines.push(truncateToWidth(colored + hint, width));

					if (state.currentLevel > 0) {
						const last = state.detections[state.detections.length - 1];
						const desc = last ? ` · ${last.description}` : "";
						lines.push(
							truncateToWidth(
								theme.fg("warning", `${LEVEL_NAMES[state.currentLevel]} ×${state.consecutiveDetections}${desc}`),
								width,
							),
						);
					}

					let info = formatCwd(ctx.cwd);
					const branch = footerData.getGitBranch();
					if (branch) info += ` (${branch})`;
					const usage = ctx.getContextUsage();
					const cw = usage?.contextWindow ?? ctx.model?.contextWindow;
					if (cw && usage && usage.percent !== null) info += ` · ctx ${Math.round(usage.percent)}%`;
					if (ctx.model) info += ` · ${ctx.model.id}`;
					lines.push(truncateToWidth(theme.fg("dim", info), width));

					const others = Array.from(footerData.getExtensionStatuses().entries())
						.filter(([k]) => k !== "antiloop")
						.map(([, v]) => v);
					if (others.length) {
						lines.push(truncateToWidth(theme.fg("dim", others.join("  ")), width));
					}

					return lines;
				},
			};
		});
		// The factory above runs synchronously inside setFooter; flag ownership
		// AFTER the call so the dispose() of a previously installed footer (which
		// clears the flag) cannot race this assignment.
		footerInstalled = true;
	}

	pi.on("message_end", async (event, ctx) => {
		if (!config.enabled) return;
		const msg = event.message;
		if (msg.role !== "assistant") return;

		let content = "";
		let thinking = "";
		if (typeof msg.content === "string") content = msg.content;
		else if (Array.isArray(msg.content)) {
			for (const p of msg.content) {
				if (p.type === "text") content += p.text;
				else if (p.type === "thinking") thinking += p.thinking;
			}
		}

		const toolCalls: TrackedToolCall[] = [];
		if (Array.isArray(msg.content)) {
			for (const p of msg.content) {
				if (p.type === "toolCall") toolCalls.push({ name: p.name, args: JSON.stringify(p.arguments ?? {}), id: p.id });
			}
		}

		if (content.length >= 50 || thinking.length >= 50 || toolCalls.length > 0) {
			state.recentMessages.push({
				content,
				thinking: thinking || undefined,
				toolCalls: toolCalls.length ? toolCalls : undefined,
				timestamp: Date.now(),
				// Monotonic: the array is trimmed below (detectionWindow + 5), so
				// recentMessages.length would repeat after the first trim and the
				// turn_end dedupe guard (turnIndex === lastDetectedTurnIndex) would
				// skip every later message — antiloop going blind mid-session.
				turnIndex: state.turnSeq++,
			});
		}
		if (state.recentMessages.length > config.detectionWindow + 5) {
			state.recentMessages = state.recentMessages.slice(-(config.detectionWindow + 5));
		}

		// v1.11 — compaction livelock (issue #3): a numeric/event signal invisible
		// to every text detector, checked BEFORE the degenerate/block early-return
		// below so it still runs when those scanners are off. A 1-token "length"
		// stop at the clamp wall extends the streak; warn once at livelockWarnAt,
		// stop the run at livelockStopAt (retrying cannot recover the session).
		if (config.detectCompactionLivelock) {
			const cw = ctx.model?.contextWindow ?? ctx.getContextUsage()?.contextWindow;
			const action = noteAssistantMessage(state.compact, config, msg, cw);
			if (action !== "none") {
				const detail = livelockDescription(state.compact, config, cw);
				state.detections.push({
					type: "compaction",
					similarity: 1,
					messageIndices: [],
					description: detail,
					timestamp: Date.now(),
				});
				if (state.detections.length > config.maxHistoryEntries) {
					state.detections = state.detections.slice(-config.maxHistoryEntries);
				}
				state.totalDetections++;
				if (action === "warn") {
					if (config.notifyOnDetection) {
						ctx.ui.notify(
							`antiloop: warning — ${detail}. The context is full and compaction is failing: free context now (/compact with a smaller slice) or start a fresh session.`,
							"warning",
						);
					}
				} else {
					// The run cannot recover by retrying: cut it before the next
					// multi-minute prefill of the same full context.
					applyLevel(3);
					hardStop(
						ctx,
						`antiloop: abort — ${detail} — run stopped. Retrying re-enters the same state: /compact with a smaller slice or start a fresh session.`,
					);
				}
				updateStatus(ctx);
			}
		}

		// v1.6/v1.7 — intra-message repetition is handled HERE, at message_end,
		// because turn_end only fires after tool execution (too late to stop the
		// 46 KB "lorem ×5000" bash from running) and an aborted generation may
		// never reach turn_end at all. The signal is self-contained (one
		// pathological payload, no peer message) so the full escalation ladder runs
		// right now; the turn-guard makes the later turn_end pass skip this message
		// and no detection is double-counted. Two flavors: degenerate (one word
		// ×hundreds) and block (whole sentences/phrases replayed — the narration
		// loop class where every cross-message detector is blind).
		if (!config.detectDegenerate && !config.detectBlockRepeats) return;
		const {
			scanMessageDegenerate,
			degenerateDescription,
			scanMessageBlock,
			blockRepeatDescription,
			nextLevel,
			isVerbatimRepeat,
			detectionTurnWeight,
		} = await import("./detect.ts");
		// Both scans run, and only a hit in the visible text or the tool arguments
		// is handled here. A thinking-only hit cannot hard-stop, so it is left to
		// turn_end: claiming the turn here would skip that turn's tool, text and
		// outcome loop checks, and a real tool loop with filler in its thinking
		// would never be stopped.
		const found: LoopDetection[] = [];
		if (config.detectDegenerate) {
			const degHit = scanMessageDegenerate(content, toolCalls, config, thinking);
			if (degHit) {
				found.push({
					type: "degenerate",
					similarity: 1,
					messageIndices: [state.recentMessages.length - 1],
					description: degenerateDescription(degHit),
					timestamp: Date.now(),
					inThinking: degHit.where === "thinking",
				});
			}
		}
		if (config.detectBlockRepeats) {
			const blkHit = scanMessageBlock(content, toolCalls, config, thinking);
			if (blkHit) {
				found.push({
					type: "block",
					similarity: 0.99,
					messageIndices: [state.recentMessages.length - 1],
					description: blockRepeatDescription(blkHit),
					timestamp: Date.now(),
					inThinking: blkHit.where === "thinking",
				});
			}
		}
		const det = found.find((d) => !d.inThinking);
		if (!det) return;
		const tracked = state.recentMessages[state.recentMessages.length - 1];
		if (tracked) state.lastDetectedTurnIndex = tracked.turnIndex;
		const prevLevel = state.currentLevel;
		state.consecutiveDetections += detectionTurnWeight([det], config);
		state.totalDetections++;
		state.detections.push(det);
		if (state.detections.length > config.maxHistoryEntries) {
			state.detections = state.detections.slice(-config.maxHistoryEntries);
		}
		applyLevel(nextLevel(state.consecutiveDetections, config));
		const level = state.currentLevel;

		if (level === 1 && prevLevel < 1) {
			// Warning: informational only (never injects — a warning must not stall).
			if (config.notifyOnDetection) {
				ctx.ui.notify(`antiloop: warning — ${det.description}`, "warning");
			}
		} else if (level === 2) {
			if (!state.steerDelivered) {
				// Steer the break message before the next LLM call. The degenerate bash
				// itself is blocked by the tool_call gate, so the model sees the block
				// reason + the steer together and can still change approach.
				if (ctx.signal !== undefined) {
					deliverForceBreak(ctx, [det]);
				} else if (prevLevel < 2 && config.notifyOnDetection) {
					ctx.ui.notify(`antiloop: force break — ${det.description}`, "error");
				}
			} else if (isVerbatimRepeat([det])) {
				// The model produced the same intra-message repetition AGAIN after the
				// break message: count it; once the ignore limit is hit, cut the run.
				state.ignoredSteerCount++;
				if (state.ignoredSteerCount >= config.ignoredSteerLimit) {
					hardStop(
						ctx,
						`antiloop: abort — repetitive output repeated ${state.ignoredSteerCount}× after the force break — run stopped; provide new instructions`,
					);
				}
			}
		} else if (level === 3) {
			// abortThreshold configured and reached: stop the run BEFORE the degenerate
			// tool calls can execute (ctx.abort kills the pending tool batch).
			hardStop(ctx, `antiloop: abort — ${det.description} — run stopped; provide new instructions`);
		}
		updateStatus(ctx);
	});

	pi.on("input", async (event) => {
		if (!config.enabled) return;
		// Messages queued by extensions (including antiloop's own force-break
		// steer) are NOT user input: they must not cool down the escalation or
		// re-arm the steer — that would defeat the force break.
		const source = (event as { source?: string } | undefined)?.source;
		if (source === "extension") return { action: "continue" };

		state.lastUserMessageTime = Date.now();
		if (state.consecutiveDetections > 0) {
			state.consecutiveDetections = Math.max(0, state.consecutiveDetections - 2);
		}
		// A real user message is a new chance: mirror the level off the cooled-down
		// counter and re-arm the force break so a fresh loop gets a fresh steer.
		applyLevel(await levelForConsecutive());
		state.steerDelivered = false;
		state.ignoredSteerCount = 0;
		// A fresh prompt re-arms the livelock hard stop: --continue into the same
		// clamp wall must be cut again, not burn another 49 minutes of prefill.
		rearmCompactStop(state.compact);
		return { action: "continue" };
	});

	/**
	 * v1.6 — degenerate bash gate. A meltdown message whose command repeats one
	 * word hundreds of times (the 46 KB "lorem ×5145" argument-wordlist brute
	 * force) must NEVER execute: it is pure context burn at best, and a real
	 * brute-force / destructive repetition at worst. message_end already
	 * escalated it; here we block the actual call before it runs. The block
	 * reason is fed back to the model as the tool error, so the next LLM call
	 * sees why the command was refused and can change approach.
	 */
	pi.on("tool_call", async (event, ctx) => {
		if (!config.enabled || !config.blockDegenerateBash) return;
		if (!isToolCallEventType("bash", event)) return;
		const command = event.input.command ?? "";
		const { findDegenerateRepetition, findRepetitiveBlock, degenerateDescription, blockRepeatDescription } = await import("./detect.ts");
		if (config.detectDegenerate) {
			const hit = findDegenerateRepetition(command, config);
			if (hit) {
				return {
					block: true,
					reason: `[antiloop] blocked: ${degenerateDescription({ ...hit, where: "bash command" })} — this is stuck generation, not a real command. Do NOT retry it: stop and take one small, concrete step instead.`,
				};
			}
		}
		if (config.detectBlockRepeats) {
			const blk = findRepetitiveBlock(command, config);
			if (blk) {
				return {
					block: true,
					reason: `[antiloop] blocked: ${blockRepeatDescription({ ...blk, where: "bash command" })} — this is stuck generation, not a real command. Do NOT retry it: stop and take one small, concrete step instead.`,
				};
			}
		}
	});

	pi.on("turn_end", async (event, ctx) => {
		if (!config.enabled) return;
		const { detectLoops, detectTaskStreams, detectionTurnWeight, isVerbatimRepeat, nextLevel, resultFingerprint, canHardStop } = await import("./detect.ts");

		const last = state.recentMessages[state.recentMessages.length - 1];
		if (!last || last.turnIndex === state.lastDetectedTurnIndex) {
			updateStatus(ctx);
			return;
		}
		state.lastDetectedTurnIndex = last.turnIndex;

		if (last.toolCalls?.length && Array.isArray(event?.toolResults)) {
			const byId = new Map<string, string | undefined>();
			for (const tr of event.toolResults) byId.set(tr.toolCallId, resultFingerprint(tr.content, tr.isError));
			for (const tc of last.toolCalls) {
				if (tc.id && tc.result === undefined) {
					const r = byId.get(tc.id);
					if (r !== undefined) tc.result = r;
				}
			}
		}

		// Recomputed batch streams (punched_log / plan_manager / … used as a
		// homogeneous task stream) — shown in the footer so the user sees why
		// antiloop stays quiet while the model performs N tasks of one type.
		const winStart = Math.max(0, state.recentMessages.length - config.detectionWindow);
		state.activeTaskStreams = Array.from(
			detectTaskStreams(state.recentMessages.slice(winStart), config).entries(),
		).map(([tool, count]) => ({ tool, count }));

		const detections = detectLoops(state, config);
		const prevLevel = state.currentLevel;

		// ---- clean turn: cool down ----------------------------------------
		if (!detections.length) {
			if (state.consecutiveDetections > 0) state.consecutiveDetections--;
			applyLevel(nextLevel(state.consecutiveDetections, config));
			if (state.currentLevel === 0) {
				state.steerDelivered = false;
				state.ignoredSteerCount = 0;
			}
			updateStatus(ctx);
			return;
		}

		// ---- detection: escalate ------------------------------------------
		// Degenerate turns count degenerateTurnWeight (default 2) points so a
		// single intra-message meltdown already reaches the warning level.
		state.consecutiveDetections = addPoints(
			state.consecutiveDetections,
			detectionTurnWeight(detections, config),
			canHardStop(detections),
		);
		state.totalDetections++;
		state.detections.push(...detections);
		if (state.detections.length > config.maxHistoryEntries) {
			state.detections = state.detections.slice(-config.maxHistoryEntries);
		}
		// Thinking-only repetition never hard-stops: at the abort level it is held
		// at force break (steer once; not counted as ignoring the break).
		applyLevel(holdThinkingOnly(nextLevel(state.consecutiveDetections, config), canHardStop(detections)));
		const level = state.currentLevel;

		// The steer is only picked up when the run keeps going after this turn.
		// On error/aborted stop reasons the agent loop returns immediately and the
		// queued message would go stale — stay armed and steer on a later turn.
		const stopReason = (event as { message?: { stopReason?: string } } | undefined)?.message?.stopReason;
		const steerable = stopReason !== "error" && stopReason !== "aborted" && ctx.signal !== undefined;

		if (level === 1 && prevLevel < 1) {
			// Warning: informational only (never injects — a warning must not stall).
			if (config.notifyOnDetection) {
				ctx.ui.notify(`antiloop: warning — ${detections[0].description}`, "warning");
			}
		} else if (level === 2) {
			if (!state.steerDelivered) {
				// First force-break turn of the episode: steer a break message
				// before the next LLM call.
				if (steerable) {
					deliverForceBreak(ctx, detections);
				} else if (prevLevel < 2 && config.notifyOnDetection) {
					ctx.ui.notify(`antiloop: force break — ${detections[0].description}`, "error");
				}
			} else if (isVerbatimRepeat(detections)) {
				// The model repeated the same message/call after being told to stop:
				// count it; once the ignore limit is hit the run is cut for good.
				state.ignoredSteerCount++;
				if (state.ignoredSteerCount >= config.ignoredSteerLimit) {
					hardStop(
						ctx,
						`antiloop: abort — the model repeated the same message ${state.ignoredSteerCount}× after the force break — run stopped; provide new instructions`,
					);
				}
			}
		} else if (level === 3) {
			// abortThreshold configured and reached: stop the run outright.
			hardStop(ctx, `antiloop: abort — ${detections[0].description} — run stopped; provide new instructions`);
		}

		updateStatus(ctx);
	});

	pi.on("session_start", async (_e, ctx) => {
		// re-read config and reset state for a fresh session
		Object.assign(config, loadConfig());
		state = newState();
		installFooter(ctx);
		updateStatus(ctx);
	});

	// v1.11 — compaction livelock evidence (issue #3). A failed compaction is
	// reported by pi as an event and appends nothing to the session file; count
	// the non-abort ones per session. A SUCCESSFUL compaction freed the context:
	// the whole livelock episode resets, so healthy long sessions never escalate.
	pi.on("session_compact_failed", async (event) => {
		if (!config.enabled || !config.detectCompactionLivelock) return;
		noteCompactFailed(state.compact, event);
	});

	pi.on("session_compact", async () => {
		if (!config.enabled) return;
		noteCompactSuccess(state.compact);
	});

	pi.on("session_shutdown", async (_e, ctx) => {
		// Restore the built-in footer ONLY if antiloop installed a custom one.
		// Clobbering another extension's footer here was half of issue #1.
		uninstallFooter(ctx);
	});

	pi.registerCommand("antiloop", {
		description: "antiloop: detect & break reasoning loops",
		getArgumentCompletions: (prefix: string) => {
			const subs = ["enable", "disable", "status", "hide", "show", "config", "log", "reset", "test"];
			return subs.filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s }));
		},
		handler: async (args, ctx) => {
			const { handleCommand } = await import("./commands.ts");
			await handleCommand(args, ctx, rt);
		},
	});
}
