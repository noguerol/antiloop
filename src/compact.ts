// antiloop — compaction livelock detector (issue #3, v1.11.0).
//
// A Pi session on a local model can enter a state where EVERY turn returns
// one token and nothing in the transcript repeats: automatic compaction
// fails, the context never shrank, and the request clamp
// (clampMaxTokensToContext, @earendil-works/pi-ai) sends the next request
// with max_tokens: 1. The measured session ran 19 turns of
// stopReason: "length" with usage.output: 1, each a single one-word thinking
// block, input GROWING ~85 tokens per cycle — 4.4M prompt tokens prefilled
// in 49.5 minutes for 17 tokens of text. No text/tool/thinking detector can
// see it: the word differs every cycle, there are no tool calls, and one
// block never crosses a similarity threshold.
//
// The state IS visible in numbers and events the extension already receives:
//   - message_end with stopReason "length", usage.output <= livelockMaxOutput
//     at usage.input >= contextWindow - livelockClampMargin (the clamp wall);
//   - session_compact_failed with a non-abort cause (auto-compaction, manual
//     /compact and the compact-and-retry path all report the same refusal);
//   - input not shrinking between such turns.
//
// This module is a PURE state machine (no pi imports) so it is trivially
// testable; index.ts wires it to message_end / session_compact_failed /
// session_compact. Escalation is independent of the text-loop ladder:
//   - livelockWarnAt (2) consecutive clamp-wall stops → warn ONCE per episode
//     with the reason and the command that frees context;
//   - livelockStopAt (3) → stop the run (ctx.abort): retrying cannot recover
//     the session, so the user must /compact with a smaller slice or start
//     fresh. Counting is per session and resets on a successful compaction;
//     any healthy assistant turn breaks the consecutive streak, so a healthy
//     long session is never penalized.

import type { AntiloopConfig } from "./types.ts";

export interface CompactLivelockState {
	/** Consecutive 1-token "length" stops at the clamp wall. */
	clampStreak: number;
	/** Non-abort compaction failures since the last successful compaction. */
	compactFailures: number;
	/** Last non-abort compaction error text (shown in the warning/stop). */
	lastCompactError?: string;
	/** One warning per episode (re-armed when the streak breaks). */
	warned: boolean;
	/** The run was already cut for this episode (re-armed on real user input
	 * so --continue into the same wall is stopped again, not burned again). */
	stopped: boolean;
}

export function newCompactState(): CompactLivelockState {
	return { clampStreak: 0, compactFailures: 0, lastCompactError: undefined, warned: false, stopped: false };
}

/** A successful compaction freed the context: the whole episode is over. */
export function noteCompactSuccess(s: CompactLivelockState): void {
	Object.assign(s, newCompactState());
}

/** Count a compaction failure. Aborted/cancelled compactions are user intent,
 * not the livelock, and never count. */
export function noteCompactFailed(s: CompactLivelockState, ev: { aborted?: boolean; errorMessage?: string }): void {
	if (ev.aborted) return;
	s.compactFailures++;
	if (ev.errorMessage) s.lastCompactError = ev.errorMessage;
}

/** Real user input re-arms the hard stop (a fresh run into the same wall must
 * be cut again) while keeping the evidence: streak, warning flag and failure
 * count survive until a healthy turn or a successful compaction. */
export function rearmCompactStop(s: CompactLivelockState): void {
	s.stopped = false;
}

/** Structural view of an assistant message_end — only the fields we need. */
export interface LivelockMessageInfo {
	stopReason?: string;
	usage?: { input?: number; output?: number };
}

/** True when this message is a 1-token "length" stop AT the clamp wall:
 * the request clamp could only afford livelockMaxOutput output tokens
 * because the input fills the context window. A length stop away from the
 * wall, or with real output, is a recoverable truncation — not this state. */
export function isClampWallStop(config: AntiloopConfig, msg: LivelockMessageInfo, contextWindow: number | undefined): boolean {
	if (msg.stopReason !== "length" || !msg.usage) return false;
	if (!contextWindow || contextWindow <= 0) return false;
	const output = msg.usage.output;
	const input = msg.usage.input;
	if (typeof output !== "number" || output > config.livelockMaxOutput) return false;
	if (typeof input !== "number") return false;
	return input >= contextWindow - config.livelockClampMargin;
}

export type LivelockAction = "none" | "warn" | "stop";

/** Feed one assistant message_end into the state machine.
 * A clamp-wall stop extends the consecutive streak (warn once at
 * livelockWarnAt, stop at livelockStopAt); ANY other assistant message breaks
 * the streak and re-arms the episode — the wall was escaped. */
export function noteAssistantMessage(
	s: CompactLivelockState,
	config: AntiloopConfig,
	msg: LivelockMessageInfo,
	contextWindow: number | undefined,
): LivelockAction {
	if (!config.detectCompactionLivelock) return "none";
	if (!isClampWallStop(config, msg, contextWindow)) {
		s.clampStreak = 0;
		s.warned = false;
		s.stopped = false;
		return "none";
	}
	s.clampStreak++;
	if (s.clampStreak >= config.livelockStopAt && !s.stopped) {
		s.stopped = true;
		return "stop";
	}
	if (s.clampStreak >= config.livelockWarnAt && !s.warned) {
		s.warned = true;
		return "warn";
	}
	return "none";
}

/** Human-readable evidence for the warning / hard stop / detection log. */
export function livelockDescription(s: CompactLivelockState, config: AntiloopConfig, contextWindow: number | undefined): string {
	const wall = contextWindow ? ` (input ≥ ${contextWindow} − ${config.livelockClampMargin})` : "";
	let d = `compaction livelock — ${s.clampStreak} consecutive ≤${config.livelockMaxOutput}-token "length" stops at the context wall${wall}`;
	if (s.compactFailures > 0) {
		d += `; ${s.compactFailures} failed compaction${s.compactFailures > 1 ? "s" : ""} since the last success`;
		if (s.lastCompactError) d += ` (${s.lastCompactError})`;
	}
	return d;
}
