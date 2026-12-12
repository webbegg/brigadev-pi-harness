import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import * as bus from "../lib/bus.ts";
import { BUS, CHANNELS, createBus, publish } from "../lib/bus.ts";
import workflowState from "../extensions/workflow-state.ts";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";

// The extension is inert in a child session (BRIGADEV_CHILD=1), which a subagent running these tests is: start from no BRIGADEV_* at all.
const savedEnv = { ...process.env };
before(() => {
	for (const key of Object.keys(process.env)) if (key.startsWith("BRIGADEV_")) delete process.env[key];
});
after(() => {
	for (const key of Object.keys(process.env)) if (key.startsWith("BRIGADEV_")) delete process.env[key];
	Object.assign(process.env, savedEnv);
});

const on = (pi: ReturnType<typeof createFakePi>, channel: string) => pi.emitted.filter((e) => e.channel === channel).map((e) => e.data as any);

test("bus: channel specs follow the dashboard's naming rules", () => {
	for (const [channel, spec] of Object.entries(CHANNELS)) {
		assert.match(channel, /^brigadev:[a-z]+$/);
		assert.match(spec.as, /^[a-z0-9_]+$/);
		if (spec.delivery !== "live") assert.ok(spec.key, `${channel} needs a key`);
	}
});

test("bus: outbound only, with no prompt or action channel and no action parser", () => {
	assert.deepEqual(Object.values(BUS).sort(), ["brigadev:agent", "brigadev:check", "brigadev:guard", "brigadev:mode", "brigadev:phase", "brigadev:todo"]);
	assert.deepEqual(Object.keys(CHANNELS).sort(), Object.values(BUS).sort());
	assert.equal("parseAction" in bus, false);
	assert.equal("onAction" in bus, false);
});

test("bus: publish survives a throwing listener", () => {
	const events = createBus();
	events.on(BUS.phase, () => {
		throw new Error("boom");
	});
	assert.doesNotThrow(() => publish(events, BUS.phase, {}));
});

test("workflow-state publishes the inferred phase over a run", async () => {
	const pi = createFakePi();
	workflowState(pi as any);
	const ctx = createFakeCtx({ cwd: "/tmp" });
	await pi.fire("agent_start", { type: "agent_start" }, ctx);
	await pi.fire("tool_execution_start", { toolCallId: "1", toolName: "read", args: { path: "a.ts" } }, ctx);
	await pi.fire("tool_execution_start", { toolCallId: "2", toolName: "edit", args: { path: "a.ts" } }, ctx);
	await pi.fire("agent_end", { type: "agent_end", messages: [] }, ctx);
	assert.deepEqual(
		on(pi, BUS.phase).map((s) => s.phase),
		["authorize", "explore", "implement", "idle"],
	);
});

test("workflow-state publishes todo snapshots and check results from tool results", async () => {
	const pi = createFakePi();
	workflowState(pi as any);
	const ctx = createFakeCtx({ cwd: "/tmp" });
	const todos = [{ id: "T1", text: "bus", status: "done" }];
	await pi.fire("tool_execution_end", { toolCallId: "t", toolName: "todo", isError: false, result: { details: { todos } } }, ctx);
	await pi.fire("tool_execution_end", { toolCallId: "c", toolName: "check", isError: false, durationMs: 12, result: { details: { command: "npm test", exitCode: 0, outcome: "pass", counts: { pass: 3, fail: 0 }, durationMs: 10 } } }, ctx);
	await pi.fire("tool_execution_end", { toolCallId: "x", toolName: "check", isError: true, result: { content: [] } }, ctx);
	assert.deepEqual(on(pi, BUS.todo), [{ scope: "todo", todos }]);
	const checks = on(pi, BUS.check);
	assert.equal(checks.length, 1, "a check without details publishes nothing");
	assert.deepEqual({ ...checks[0], at: 0 }, { id: "c", command: "npm test", outcome: "pass", exitCode: 0, counts: { pass: 3, fail: 0 }, durationMs: 10, at: 0 });
	// Counts are published as numbers only, whatever the details hold (the bus type promises pass/fail/skipped numbers).
	await pi.fire("tool_execution_end", { toolCallId: "d", toolName: "check", isError: false, result: { details: { command: "npm test", outcome: "fail", counts: { pass: 2, fail: "1", skipped: 4, extra: 9 } } } }, ctx);
	await pi.fire("tool_execution_end", { toolCallId: "e", toolName: "check", isError: false, result: { details: { command: "npm test", outcome: "unknown", counts: "3 passed" } } }, ctx);
	assert.deepEqual(on(pi, BUS.check).slice(1).map((check) => check.counts), [{ pass: 2, skipped: 4 }, undefined]);
});

test("workflow-state installs the dashboard adapter: channels declared, probe answered", () => {
	const pi = createFakePi();
	workflowState(pi as any);
	assert.equal(pi.emitted.filter((e) => e.channel === "dashboard:register-event-forward").length, 1);
	const probe = { modules: [] as any[] };
	pi.events.emit("ui:list-modules", probe);
	assert.ok(probe.modules.some((m) => m.kind === "breadcrumb" && m.namespace === "brigadev"));
});

test("workflow-state: shutting down removes its dashboard adapter, so a reload on the same bus leaves one footer segment", async () => {
	const bus = createBus();
	const load = () => {
		const pi = createFakePi();
		pi.events = bus;
		workflowState(pi as any);
		return pi;
	};
	const footers = (id: string) => {
		const probe = { modules: [] as any[] };
		bus.emit("ui:list-modules", probe);
		return probe.modules.filter((m) => m.kind === "footer-segment" && m.id === id).length;
	};
	const ctx = createFakeCtx({ cwd: "/tmp" });
	const first = load();
	const second = load(); // a reload: Pi's bus outlives the extension
	bus.emit(BUS.mode, { scope: "mode", mode: "normal" });
	assert.equal(footers("mode"), 2, "both adapters answer until the first is shut down");
	await first.fire("session_shutdown", { type: "session_shutdown" }, ctx);
	assert.equal(footers("mode"), 1);
	await second.fire("session_shutdown", { type: "session_shutdown" }, ctx);
	assert.equal(footers("mode"), 0);
	await second.fire("session_shutdown", { type: "session_shutdown" }, ctx); // twice is harmless
});

test("workflow-state: the phase moves on calls made inside a codemode script (Pi reports them with parentToolCallId)", async () => {
	const pi = createFakePi();
	workflowState(pi as any);
	const ctx = createFakeCtx({ cwd: "/tmp" });
	await pi.fire("agent_start", { type: "agent_start" }, ctx);
	await pi.fire("tool_execution_start", { toolCallId: "c1", toolName: "codemode", args: {} }, ctx);
	await pi.fire("tool_execution_start", { toolCallId: "c1/1", parentToolCallId: "c1", toolName: "read", args: { path: "a.ts" } }, ctx);
	await pi.fire("tool_execution_start", { toolCallId: "c1/2", parentToolCallId: "c1", toolName: "edit", args: { path: "a.ts" } }, ctx);
	await pi.fire("tool_execution_start", { toolCallId: "c1/3", parentToolCallId: "c1", toolName: "bash", args: { command: "npm test" } }, ctx);
	assert.deepEqual(on(pi, BUS.phase).map((s) => s.phase), ["authorize", "explore", "implement", "check"]);
});

test("workflow-state: a codemode call whose nested calls Pi does not report counts as explore, not a stall at authorize", async () => {
	const pi = createFakePi();
	workflowState(pi as any);
	const ctx = createFakeCtx({ cwd: "/tmp" });
	await pi.fire("agent_start", { type: "agent_start" }, ctx);
	await pi.fire("tool_execution_start", { toolCallId: "c1", toolName: "codemode", args: {} }, ctx);
	const phases = on(pi, BUS.phase);
	assert.equal(phases.at(-1).phase, "explore");
	assert.equal(phases.at(-1).detail, "codemode");
});

test("workflow-state: commands and details that leave for the bus are redacted", async () => {
	const pi = createFakePi();
	workflowState(pi as any);
	const ctx = createFakeCtx({ cwd: "/tmp" });
	await pi.fire("agent_start", { type: "agent_start" }, ctx);
	await pi.fire("tool_execution_start", { toolCallId: "1", toolName: "bash", args: { command: "git push https://me:hunter2@github.com/o/r.git && npm test --password=hunter2" } }, ctx);
	await pi.fire("tool_execution_end", { toolCallId: "c", toolName: "check", isError: false, result: { details: { command: "npm test --token=hunter2", outcome: "pass" } } }, ctx);
	const raw = JSON.stringify(pi.emitted);
	assert.ok(!raw.includes("hunter2"), raw);
	assert.match(on(pi, BUS.phase).at(-1).detail, /https:\/\/\*\*\*@github\.com/);
	assert.equal(on(pi, BUS.check)[0].command, "npm test --token=***");
});

test("workflow-state stays silent in a subagent", async () => {
	const previous = process.env.BRIGADEV_CHILD;
	process.env.BRIGADEV_CHILD = "1";
	try {
		const pi = createFakePi();
		workflowState(pi as any);
		assert.equal(pi.handlers.size, 0);
	} finally {
		if (previous === undefined) delete process.env.BRIGADEV_CHILD;
		else process.env.BRIGADEV_CHILD = previous;
	}
});
