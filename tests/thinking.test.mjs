// antiloop — thinking-only repetition must not hard-stop the run.
//
// A reasoning model at long context can fill its thinking with a replayed
// filler ("OK. (Tool call.) Let me run." ×50) and still emit a correct, new
// tool call every turn. The block detector rightly flags the thinking, but a
// hard stop at that point only cancels the message's own (non-looping) tool
// calls. These tests drive the real extension through message_end/turn_end
// with only the pi host stubbed (same harness as status.test.mjs).
//
// Run with: node --test tests/*.test.mjs (Node 22.15+ / 24+).

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const agentDir = mkdtempSync(join(tmpdir(), "antiloop-test-"));
after(() => rmSync(agentDir, { recursive: true, force: true }));

const hostModules = {
	"@earendil-works/pi-coding-agent": `
		export const getAgentDir = () => ${JSON.stringify(agentDir)};
		export const isToolCallEventType = (name, event) => event.toolName === name;
	`,
	"@earendil-works/pi-tui": "export const truncateToWidth = (text) => text;",
};
registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier in hostModules) {
			return { url: `data:text/javascript,${encodeURIComponent(hostModules[specifier])}`, shortCircuit: true };
		}
		return nextResolve(specifier, context);
	},
});

const { default: extension } = await import("../src/index.ts");

const theme = { fg: (_color, text) => text };
const footerData = {
	getGitBranch: () => "main",
	getExtensionStatuses: () => new Map(),
};

/** A footer owned by some other extension (pi-statusline, …). */
function otherExtensionFooter() {
	return () => ({ dispose() {}, invalidate() {}, render: () => ["other"] });
}

function makeApp() {
	const hooks = new Map();
	const statuses = new Map();
	const notifications = [];
	const steers = [];
	/** Every value handed to ctx.ui.setFooter — undefined included. */
	const footerCalls = [];
	let command;
	let component;
	let aborted = false;

	const ctx = {
		mode: "tui",
		cwd: "/tmp/project",
		signal: new AbortController().signal,
		model: { id: "test-model", contextWindow: 200_000 },
		isIdle: () => true,
		abort() {
			aborted = true;
		},
		getContextUsage: () => ({ contextWindow: 200_000, percent: 0.1 }),
		ui: {
			theme,
			setStatus(key, value) {
				statuses.set(key, value);
			},
			// Mirrors pi: dispose the current custom footer, then install the new
			// one (or restore the built-in footer for undefined).
			setFooter(factory) {
				footerCalls.push(factory);
				component?.dispose?.();
				component = factory ? factory({ requestRender() {} }, theme, footerData) : undefined;
			},
			notify(...args) {
				notifications.push(args);
			},
			onTerminalInput() {
				return () => {};
			},
			async select(_title, items) {
				return items.find((item) => item.includes("hide status:"));
			},
		},
	};

	extension({
		on(name, handler) {
			hooks.set(name, handler);
		},
		registerCommand(_name, options) {
			command = options.handler;
		},
		sendUserMessage(...args) {
			steers.push(args);
		},
	});

	return {
		ctx,
		statuses,
		notifications,
		steers,
		footerCalls,
		get aborted() {
			return aborted;
		},
		emit: (name, event = {}) => hooks.get(name)(event, ctx),
		command: (args) => command(args, ctx),
	};
}

/**
 * Boot the extension with `config` persisted. `preFooter` is installed BEFORE
 * session_start, the way another extension's footer already is when antiloop
 * initializes.
 */
async function start(config, { preFooter } = {}) {
	writeFileSync(join(agentDir, "antiloop.json"), JSON.stringify(config));
	const app = makeApp();
	if (preFooter) app.ctx.ui.setFooter(preFooter);
	await app.emit("session_start");
	return app;
}

const FILLER = "Let me run the next step.\n\n" + "OK.\n\n(Tool call.)\n\nLet me run.\n\nDoing it.\n\n".repeat(30);

/** One agent turn: an assistant message with `thinking`/`text` and one tool
 * call, then turn_end with that call's (distinct, successful) result. */
async function turn(app, i, { thinking = "", text = "", command = `echo step ${i}`, tool = "bash", args, output } = {}) {
	const id = `call-${i}`;
	const content = [];
	if (thinking) content.push({ type: "thinking", thinking });
	if (text) content.push({ type: "text", text });
	content.push({ type: "toolCall", id, name: tool, arguments: args ?? { command } });
	await app.emit("message_end", { message: { role: "assistant", content } });
	if (app.aborted) return; // ctx.abort() cancels the turn's tool calls
	await app.emit("turn_end", {
		message: { stopReason: "toolUse" },
		toolResults: [{ toolCallId: id, content: [{ type: "text", text: output ?? `output of ${command} #${i}` }], isError: false }],
	});
}

test("thinking-only filler with distinct tool calls is steered but never aborted (abortThreshold set)", async () => {
	const app = await start({ abortThreshold: 8 });
	for (let i = 0; i < 12; i++) await turn(app, i, { thinking: FILLER, text: `Step ${i}: running check number ${i}.` });
	assert.ok(app.notifications.some(([m]) => /thinking/.test(m)), "the thinking filler is detected");
	assert.equal(app.steers.length, 1, "one force-break steer for the episode");
	assert.equal(app.aborted, false);
	assert.doesNotMatch(app.statuses.get("antiloop") ?? "", /🚨/, "the abort level is not shown");
	await turn(app, 12, { text: "All checks done." }); // a clean turn
	assert.doesNotMatch(app.statuses.get("antiloop") ?? "", /🚨/, "nor after a clean turn");
});

test("thinking-only filler is not counted as ignoring the force break (default config)", async () => {
	const app = await start({});
	for (let i = 0; i < 8; i++) await turn(app, i, { thinking: FILLER });
	assert.equal(app.steers.length, 1);
	assert.equal(app.aborted, false);
});

test("the same filler in the visible text still hard-stops after the force break", async () => {
	const app = await start({});
	for (let i = 0; i < 8 && !app.aborted; i++) await turn(app, i, { text: FILLER });
	assert.equal(app.steers.length, 1);
	assert.equal(app.aborted, true);
});

test("a visible-output detection still reaches the abort level after thinking-only turns", async () => {
	const app = await start({ abortThreshold: 8 });
	for (let i = 0; i < 10; i++) await turn(app, i, { thinking: FILLER });
	assert.equal(app.aborted, false);
	await turn(app, 10, { text: FILLER });
	assert.equal(app.aborted, true);
});

// Regressions from review: thinking-only evidence must never shield a loop that
// is also visible in the output or the tool calls.

test("a real tool loop with filler thinking still hard-stops (default config)", async () => {
	const app = await start({});
	for (let i = 0; i < 12 && !app.aborted; i++) {
		await turn(app, i, { thinking: FILLER, command: "cat /etc/hosts", output: "127.0.0.1 localhost" });
	}
	assert.equal(app.aborted, true);
});

test("repetition in the visible text is not masked by a degenerate thinking hit", async () => {
	const app = await start({});
	for (let i = 0; i < 8 && !app.aborted; i++) await turn(app, i, { thinking: "OK ".repeat(600), text: FILLER });
	assert.equal(app.aborted, true);
});

test("repetition in a non-bash tool's arguments is not masked by thinking filler", async () => {
	const app = await start({});
	for (let i = 0; i < 8 && !app.aborted; i++) {
		await turn(app, i, { thinking: FILLER, tool: "write", args: { path: `/tmp/f${i}.txt`, content: FILLER } });
	}
	assert.equal(app.aborted, true);
});

test("thinking-only filler still gets the steer when abortThreshold <= forceBreakThreshold", async () => {
	const app = await start({ abortThreshold: 3, forceBreakThreshold: 3 });
	for (let i = 0; i < 8; i++) await turn(app, i, { thinking: FILLER });
	assert.equal(app.steers.length, 1);
	assert.equal(app.aborted, false);
});
