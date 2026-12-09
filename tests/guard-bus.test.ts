// extensions/guard.ts on the bus: the guard publishes its decisions and mode; its questions are Pi dialogs only, closed by the run's abort.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { BUS, type GuardDecision, type ModeState } from "../lib/bus.ts";
import { createFakeCtx, createFakePi, type FakeCtx, type FakePi } from "./helpers/fake-pi.ts";
import { installPiStubs } from "./helpers/pi-stubs-loader.ts";
import { DETAILS_LABEL } from "../lib/human-prompt.ts";
import { SESSION_LABEL } from "../lib/permission-dialog.ts";
import { selectVia } from "./helpers/rpc-select.ts";

const saved = { ...process.env };
let dir: string, project: string;
let uninstall: () => void;
let guard: (pi: any) => void;
let counter = 0;

before(async () => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "guard-bus-")));
	project = join(dir, "project");
	const agentDir = join(dir, "agent");
	mkdirSync(project, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	for (const k of Object.keys(process.env)) if (k.startsWith("BRIGADEV_")) delete process.env[k];
	process.env.BRIGADEV_HOME = join(dir, "bhome");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	writeFileSync(join(agentDir, "brigadev.json"), JSON.stringify({}));
	uninstall = installPiStubs();
	guard = (await import("../extensions/guard.ts")).default;
});
after(() => {
	uninstall();
	for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
	Object.assign(process.env, saved);
	rmSync(dir, { recursive: true, force: true });
});

interface Dialog {
	title: string;
	body: string;
	signal?: AbortSignal;
	/** Yes/No, or an offered option's label (the session yes, Show details: see tests/helpers/rpc-select.ts). */
	resolve: (value: boolean | string) => void;
}

/** A parent session with a guard; its confirm dialog stays open until the test settles it. */
async function session(options: { hasUI?: boolean; mode?: "yolo"; signal?: AbortSignal } = {}) {
	const pi: FakePi = createFakePi();
	guard(pi);
	const ctx: FakeCtx = createFakeCtx({ cwd: project, hasUI: options.hasUI });
	// Pi's `ctx.signal`: the run's abort signal (Esc).
	if (options.signal) (ctx as any).signal = options.signal;
	const dialogs: Dialog[] = [];
	(ctx.ui as any).confirm = (title: string, body: string, opts?: { signal?: AbortSignal }) => new Promise<boolean | string>((resolve) => dialogs.push({ title, body, signal: opts?.signal, resolve }));
	(ctx.ui as any).select = selectVia((title, body, opts) => (ctx.ui as any).confirm(title, body, opts));
	if (options.mode) (ctx as any).sessionManager = { getBranch: () => [{ type: "custom", customType: "brigadev-mode", data: { mode: options.mode } }] };
	await pi.fire("session_start", {}, ctx);

	const channel = <T>(name: string) => pi.emitted.filter((e) => e.channel === name).map((e) => e.data as T);
	const call = (toolName: string, input: unknown) => {
		const toolCallId = `call-${++counter}`;
		const result = (async () => {
			for (const handler of pi.handlers.get("tool_call") ?? []) {
				const r = (await handler({ toolName, toolCallId, input }, ctx)) as { block?: boolean; reason?: string } | undefined;
				if (r?.block) return r;
			}
			return undefined;
		})();
		return { toolCallId, result };
	};
	const dialog = async (n: number) => {
		for (let i = 0; i < 200 && dialogs.length < n; i++) await new Promise((resolve) => setImmediate(resolve));
		assert.equal(dialogs.length, n, `dialog ${n} opened`);
		return dialogs[n - 1];
	};
	return { pi, ctx, dialogs, dialog, call, decisions: () => channel<GuardDecision>(BUS.guard), modes: () => channel<ModeState>(BUS.mode), prompts: () => channel<unknown>("brigadev:prompt") };
}

describe("guard decisions on the bus", () => {
	it("a yes lets the call run and publishes confirm then allow; no prompt is published", async () => {
		const s = await session();
		const { toolCallId, result } = s.call("bash", { command: "rm -rf build" });
		const asked = await s.dialog(1);
		assert.match(asked.title, /^brigadev · Needs your permission: /);
		asked.resolve(true);
		assert.equal(await result, undefined);
		assert.deepEqual(s.decisions().map((d) => [d.action, d.toolCallId, d.tool]), [["confirm", toolCallId, "bash"], ["allow", toolCallId, "bash"]]);
		assert.equal(s.decisions()[0].subject, "rm -rf build");
		assert.equal(s.decisions()[0].reason, "brigadev: rm recursive removal", "the bus keeps the classifier's terse reason");
		assert.deepEqual(s.prompts(), []);
	});

	it("a no blocks the call and publishes confirm then block with the reason", async () => {
		const s = await session();
		const { toolCallId, result } = s.call("bash", { command: "rm -rf build" });
		(await s.dialog(1)).resolve(false);
		const blocked = await result;
		assert.equal(blocked?.block, true);
		assert.match(String(blocked?.reason), /User declined/);
		const decisions = s.decisions();
		assert.deepEqual(decisions.map((d) => [d.action, d.toolCallId]), [["confirm", toolCallId], ["block", toolCallId]]);
		assert.match(String(decisions[1].reason), /User declined/);
		assert.notEqual(decisions[0].id, decisions[1].id);
	});

	// #97: an RPC client (T3 Code) answers through Pi's select, which offers more than Yes/No.
	it("an RPC client's Show details asks again with the details", async () => {
		const s = await session();
		const { result } = s.call("bash", { command: "rm -rf build" });
		(await s.dialog(1)).resolve(DETAILS_LABEL);
		const details = await s.dialog(2);
		assert.equal(details.title, s.dialogs[0].title);
		assert.ok(details.body.length > s.dialogs[0].body.length && details.body.startsWith(s.dialogs[0].body), "the same question, with the details below");
		details.resolve(true);
		assert.equal(await result, undefined);
	});

	it("an RPC client's session yes grants the action: the same action asks nothing more", async () => {
		const s = await session();
		const first = s.call("bash", { command: "gh pr comment 1 --body thanks" });
		(await s.dialog(1)).resolve(SESSION_LABEL);
		assert.equal(await first.result, undefined);
		const second = s.call("bash", { command: "gh pr comment 2 --body again" });
		let settled = false;
		void second.result.then(() => (settled = true));
		for (let i = 0; i < 500 && !settled && s.dialogs.length < 2; i++) await new Promise((resolve) => setImmediate(resolve));
		// A question here is the bug: answer it no so the test fails instead of waiting for ever.
		if (s.dialogs.length > 1) s.dialogs[1].resolve(false);
		assert.equal(await second.result, undefined);
		assert.equal(s.dialogs.length, 1);
	});

	it("an RPC answer that was not offered fails loudly in the helper", async () => {
		const select = selectVia(() => SESSION_LABEL);
		await assert.rejects(select("title\nbody", ["Yes", "No"]), /was not offered/);
	});

	it("an aborted run closes the pending dialog and blocks the call; a late yes changes nothing", async () => {
		const run = new AbortController();
		const s = await session({ signal: run.signal });
		const { result } = s.call("bash", { command: "rm -rf build" });
		const asked = await s.dialog(1);
		run.abort();
		const blocked = await result;
		assert.equal(blocked?.block, true);
		assert.equal(asked.signal?.aborted, true, "the dialog got the abort");
		asked.resolve(true);
		assert.equal(s.decisions().at(-1)?.action, "block");
	});

	it("the decision's subject is redacted; the dialog still shows the real command", async () => {
		const s = await session();
		const { result } = s.call("bash", { command: "rm -rf build && curl -H 'Authorization: Bearer abc.def' https://me:hunter2@x.test --password=hunter2" });
		const asked = await s.dialog(1);
		const published = JSON.stringify(s.decisions());
		for (const leak of ["hunter2", "abc.def"]) assert.ok(!published.includes(leak), `leaked ${leak}`);
		assert.match(s.decisions()[0].subject ?? "", /https:\/\/\*\*\*@x\.test/);
		assert.match(asked.body, /hunter2/, "the person at the terminal sees the real command");
		asked.resolve(false);
		await result;
	});

	it("a hard block publishes a block decision and asks nothing", async () => {
		const s = await session();
		const { toolCallId, result } = s.call("bash", { command: "rm -rf ~" });
		assert.equal((await result)?.block, true);
		assert.equal(s.dialogs.length, 0);
		assert.deepEqual(s.decisions().map((d) => [d.action, d.toolCallId]), [["block", toolCallId]]);
	});

	it("without a UI the answer is no without asking; the block is published", async () => {
		const s = await session({ hasUI: false });
		const { result } = s.call("read", { path: ".env" });
		assert.equal((await result)?.block, true);
		assert.equal(s.dialogs.length, 0);
		assert.deepEqual(s.decisions().map((d) => d.action), ["block"]);
	});

	it("an ordinary allowed call publishes no decision", async () => {
		const s = await session();
		const { result } = s.call("bash", { command: "echo hello" });
		assert.equal(await result, undefined);
		assert.equal((await s.call("read", { path: "README.md" }).result), undefined);
		assert.equal(s.decisions().length, 0);
	});
});

describe("guard mode on the bus", () => {
	it("publishes the mode at session start, after it is restored", async () => {
		const normal = await session();
		assert.deepEqual(normal.modes(), [{ scope: "mode", mode: "normal" }]);
		const yolo = await session({ mode: "yolo" });
		assert.deepEqual(yolo.modes(), [{ scope: "mode", mode: "yolo" }]);
	});

	it("publishes every mode change", async () => {
		const s = await session();
		await s.pi.commands.get("brigadev:mode").handler("yolo", s.ctx);
		await s.pi.commands.get("brigadev:mode").handler("normal", s.ctx);
		assert.deepEqual(s.modes().map((m) => m.mode), ["normal", "yolo", "normal"]);
	});
});
