// antiloop — compaction livelock (issue #3): the 1-token wall no text-based
// detector can see.
//
// Failed compaction + the request clamp (max_tokens: 1) make every turn a
// stopReason "length" with usage.output 1 at a full context window. Nothing
// repeats in the transcript, so the guard counts events/usage numbers:
// warn once at 2 consecutive clamp-wall stops, stop the run at 3; reset on a
// successful compaction or any healthy turn.
//
// Unit tests drive the pure state machine (src/compact.ts); integration tests
// drive the real extension through message_end / session_compact_failed /
// session_compact with only the pi host stubbed (same harness as
// thinking.test.mjs).
//
// Run with: node --test tests/*.test.mjs (Node 22.15+ / 24+).

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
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
const { DEFAULT_CONFIG } = await import("../src/config.ts");
const {
	newCompactState,
	noteCompactFailed,
	noteCompactSuccess,
	noteAssistantMessage,
	isClampWallStop,
	rearmCompactStop,
	livelockDescription,
} = await import("../src/compact.ts");

const CW = 200_000;
const theme = { fg: (_color, text) => text };
const footerData = { getGitBranch: () => "main", getExtensionStatuses: () => new Map() };

function makeApp() {
	const hooks = new Map();
	const statuses = new Map();
	const notifications = [];
	const steers = [];
	let command;
	let abortCount = 0;

	const ctx = {
		mode: "tui",
		cwd: "/tmp/project",
		signal: new AbortController().signal,
		model: { id: "test-model", contextWindow: CW },
		isIdle: () => true,
		abort() {
			abortCount++;
		},
		getContextUsage: () => ({ contextWindow: CW, percent: 0.99 }),
		ui: {
			theme,
			setStatus(key, value) {
				statuses.set(key, value);
			},
			setFooter(factory) {
				factory?.({ requestRender() {} }, theme, footerData);
			},
			notify(...args) {
				notifications.push(args);
			},
			onTerminalInput() {
				return () => {};
			},
			async select(_title, items) {
				return items[0];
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
		get abortCount() {
			return abortCount;
		},
		emit: (name, event = {}) => hooks.get(name)(event, ctx),
		command: (args) => command(args, ctx),
	};
}

async function start(config) {
	writeFileSync(join(agentDir, "antiloop.json"), JSON.stringify(config));
	const app = makeApp();
	await app.emit("session_start");
	return app;
}

/** One clamp-wall turn: stopReason "length", 1 output token, input at the wall.
 * The single one-word thinking block is below the tracking threshold — exactly
 * the real session, where nothing is tracked and nothing repeats. */
const clampMessage = (i) => ({
	message: {
		role: "assistant",
		stopReason: "length",
		usage: { input: CW - 100 + i, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: CW - 99 + i },
		content: [{ type: "thinking", thinking: `word${i}` }],
	},
});

const HEALTHY_REPORTS = [
	"The build finished green and the artifact landed in the dist folder as expected.",
	"Checked the database migration: every table has the new column and the index is present.",
	"The HTTP probe returned 200 with the expected JSON payload from the staging endpoint.",
	"Reviewed the diff of the parser change; the tokenizer now handles quoted strings correctly.",
	"Disk usage on the volume dropped after the cleanup job removed the old snapshots.",
	"The cron schedule was updated and the next run is queued for the top of the hour.",
	"Verified the TLS certificate chain: the intermediate is served and expiry is far away.",
	"The queue consumer processed the backlog and the lag metric is back to zero.",
	"Compared the two config files; only the log level differs between the environments.",
	"Ran the smoke suite against the preview deploy and every route answered correctly.",
];

const healthyMessage = (i) => ({
	message: {
		role: "assistant",
		stopReason: "stop",
		usage: { input: CW - 100, output: 300, cacheRead: 0, cacheWrite: 0, totalTokens: CW + 200 },
		content: [{ type: "text", text: HEALTHY_REPORTS[i % HEALTHY_REPORTS.length] }],
	},
});

const compactFailed = (over = {}) => ({
	reason: "threshold",
	aborted: false,
	willRetry: false,
	fromExtension: false,
	errorMessage: "Summarization failed: generation hit the token cap and the summary is incomplete",
	...over,
});

const livelockNotifications = (app) => app.notifications.filter(([m]) => /compaction livelock/.test(m));

// ---------------------------------------------------------------------------
// Integration: the real extension through pi events
// ---------------------------------------------------------------------------

test("livelock: failed compaction + 3 clamp-wall stops → warn once at 2, abort at 3, no steer", async () => {
	const app = await start({});
	await app.emit("session_compact_failed", compactFailed());
	await app.emit("message_end", clampMessage(0));
	assert.equal(app.abortCount, 0);
	assert.equal(livelockNotifications(app).length, 0);
	await app.emit("message_end", clampMessage(1));
	assert.equal(livelockNotifications(app).length, 1, "one warning at 2 consecutive");
	assert.match(livelockNotifications(app)[0][0], /failed compaction/, "the warning names the failed compaction");
	assert.equal(app.abortCount, 0);
	await app.emit("message_end", clampMessage(2));
	assert.equal(app.abortCount, 1, "the 3rd consecutive clamp stop cuts the run");
	assert.equal(livelockNotifications(app).length, 2, "warn + stop, nothing more");
	assert.equal(app.steers.length, 0, "no force-break steer: steering cannot fix a full context");
	assert.match(app.statuses.get("antiloop") ?? "", /🚨/, "the abort level is shown");
});

test("healthy long session at the wall never warns or aborts", async () => {
	const app = await start({});
	await app.emit("session_compact_failed", compactFailed());
	await app.emit("session_compact_failed", compactFailed({ reason: "overflow" }));
	for (let i = 0; i < 10; i++) {
		await app.emit("message_end", healthyMessage(i));
		await app.emit("turn_end", { message: { stopReason: "stop" }, toolResults: [] });
	}
	assert.equal(app.abortCount, 0);
	assert.equal(livelockNotifications(app).length, 0, "failed compactions alone never escalate");
});

test("alternating clamp stops and healthy turns never reach 2 consecutive", async () => {
	const app = await start({});
	for (let i = 0; i < 6; i++) {
		await app.emit("message_end", clampMessage(i));
		await app.emit("message_end", healthyMessage(i));
	}
	assert.equal(app.abortCount, 0);
	assert.equal(livelockNotifications(app).length, 0);
});

test("a successful compaction resets the episode (warn again, still no abort)", async () => {
	const app = await start({});
	await app.emit("message_end", clampMessage(0));
	await app.emit("message_end", clampMessage(1));
	assert.equal(livelockNotifications(app).length, 1);
	await app.emit("session_compact", { reason: "manual", willRetry: false, fromExtension: false, compactionEntry: {} });
	await app.emit("message_end", clampMessage(2));
	await app.emit("message_end", clampMessage(3));
	assert.equal(livelockNotifications(app).length, 2, "a new episode warns again");
	assert.equal(app.abortCount, 0, "the streak restarted, so 2 fresh stops do not abort");
});

test("detectCompactionLivelock: false stays silent", async () => {
	const app = await start({ detectCompactionLivelock: false });
	await app.emit("session_compact_failed", compactFailed());
	for (let i = 0; i < 5; i++) await app.emit("message_end", clampMessage(i));
	assert.equal(app.abortCount, 0);
	assert.equal(livelockNotifications(app).length, 0);
});

test("recoverable truncations are not the livelock (real output / away from the wall)", async () => {
	const app = await start({});
	for (let i = 0; i < 5; i++) {
		// length stop WITH real output at the wall: a normal truncation
		await app.emit("message_end", {
			message: { role: "assistant", stopReason: "length", usage: { input: CW - 100, output: 50 }, content: [{ type: "text", text: "a long partial answer ".repeat(10) }] },
		});
		// 1-token length stop far from the wall: not the clamp
		await app.emit("message_end", {
			message: { role: "assistant", stopReason: "length", usage: { input: 1000, output: 1 }, content: [{ type: "thinking", thinking: "hm" }] },
		});
	}
	assert.equal(app.abortCount, 0);
	assert.equal(livelockNotifications(app).length, 0);
});

test("user input re-arms the hard stop: --continue into the same wall is cut again", async () => {
	const app = await start({});
	for (let i = 0; i < 3; i++) await app.emit("message_end", clampMessage(i));
	assert.equal(app.abortCount, 1);
	await app.emit("input", { source: "user", message: { role: "user", content: "continue" } });
	await app.emit("message_end", clampMessage(3));
	assert.equal(app.abortCount, 2, "the streak survived; the fresh run is stopped again immediately");
});

test("aborted compactions never count toward the evidence", async () => {
	const app = await start({});
	for (let i = 0; i < 4; i++) await app.emit("session_compact_failed", compactFailed({ aborted: true, errorMessage: undefined }));
	await app.emit("message_end", clampMessage(0));
	await app.emit("message_end", clampMessage(1));
	const warn = livelockNotifications(app)[0]?.[0] ?? "";
	assert.doesNotMatch(warn, /failed compaction/, "user-cancelled compactions are not livelock evidence");
});

// ---------------------------------------------------------------------------
// Unit: the pure state machine
// ---------------------------------------------------------------------------

const cfg = { ...DEFAULT_CONFIG };
const clamp = { stopReason: "length", usage: { input: CW - 100, output: 1 } };

test("unit: custom thresholds (warnAt 3, stopAt 5) and one warn per episode", () => {
	const c = { ...cfg, livelockWarnAt: 3, livelockStopAt: 5 };
	const s = newCompactState();
	const actions = [];
	for (let i = 0; i < 6; i++) actions.push(noteAssistantMessage(s, c, clamp, CW));
	assert.deepEqual(actions, ["none", "none", "warn", "none", "stop", "none"]);
});

test("unit: output 0 counts, output 2 does not; missing usage/contextWindow is safe", () => {
	assert.ok(isClampWallStop(cfg, { stopReason: "length", usage: { input: CW, output: 0 } }, CW));
	assert.ok(!isClampWallStop(cfg, { stopReason: "length", usage: { input: CW, output: 2 } }, CW));
	assert.ok(!isClampWallStop(cfg, { stopReason: "length" }, CW));
	assert.ok(!isClampWallStop(cfg, clamp, undefined));
	assert.ok(!isClampWallStop(cfg, { stopReason: "stop", usage: { input: CW, output: 1 } }, CW));
});

test("unit: rearmCompactStop keeps the evidence but re-arms the stop", () => {
	const s = newCompactState();
	noteAssistantMessage(s, cfg, clamp, CW);
	noteAssistantMessage(s, cfg, clamp, CW);
	assert.equal(noteAssistantMessage(s, cfg, clamp, CW), "stop");
	rearmCompactStop(s);
	assert.equal(s.clampStreak, 3);
	assert.equal(noteAssistantMessage(s, cfg, clamp, CW), "stop", "the next clamp stop cuts the new run");
});

test("unit: noteCompactFailed ignores aborted, keeps the last error; success resets all", () => {
	const s = newCompactState();
	noteCompactFailed(s, { aborted: true, errorMessage: "cancelled" });
	assert.equal(s.compactFailures, 0);
	noteCompactFailed(s, { aborted: false, errorMessage: "cap hit" });
	noteCompactFailed(s, { aborted: false, errorMessage: "cap hit again" });
	assert.equal(s.compactFailures, 2);
	assert.match(livelockDescription(s, cfg, CW), /2 failed compactions.*cap hit again/);
	noteCompactSuccess(s);
	assert.deepEqual(s, newCompactState());
});
