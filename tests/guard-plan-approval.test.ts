// plan-first-workflow S5: the agent never approves a plan. The guard blocks write/edit calls (parent and child) that put an
// `Approved:` line into a feature document under the repo docs tasks/; /brigadev:ready (deterministic code) is the only writer.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { PLAN_APPROVAL_BLOCK, writesPlanApproval } from "../lib/guard-rules.ts";
import { installPiStubs } from "./helpers/pi-stubs-loader.ts";
import { selectVia } from "./helpers/rpc-select.ts";

const RECEIPT = "Approved: sha256:0123456789abcdef (2026-11-30)";

describe("writesPlanApproval", () => {
	it("is true for a write whose content has an Approved: line", () => {
		assert.equal(writesPlanApproval("write", { path: "a.md", content: `# F\n${RECEIPT}\n\n## Specs\n` }), true);
		assert.equal(writesPlanApproval("write", { path: "a.md", content: "# F\nObjective: x. Approved by nobody.\n" }), false);
	});

	it("is true for an edit whose new text has an Approved: line, in any of its edits or the single-edit form", () => {
		assert.equal(writesPlanApproval("edit", { path: "a.md", edits: [{ oldText: "a", newText: "b" }, { oldText: "Objective: x.", newText: `Objective: x.\n${RECEIPT}` }] }), true);
		assert.equal(writesPlanApproval("edit", { path: "a.md", oldText: "x", newText: RECEIPT }), true);
		assert.equal(writesPlanApproval("edit", { path: "a.md", edits: [{ oldText: RECEIPT, newText: "" }] }), false, "removing a receipt only revokes it");
	});

	it("is false for other tools and malformed input", () => {
		assert.equal(writesPlanApproval("read", { path: "a.md", content: RECEIPT }), false);
		assert.equal(writesPlanApproval("edit", { path: "a.md", edits: "nope" }), false);
		assert.equal(writesPlanApproval("write", null), false);
	});
});

const saved = { ...process.env };
let dir: string, repo: string, home: string;
let uninstall: () => void;
let guard: (pi: any) => void;

before(async () => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "guard-approval-")));
	repo = join(dir, "repo");
	home = join(dir, "home");
	mkdirSync(repo, { recursive: true });
	mkdirSync(join(home, ".pi", "agent"), { recursive: true });
	for (const k of Object.keys(process.env)) if (k.startsWith("BRIGADEV_")) delete process.env[k];
	process.env.BRIGADEV_HOME = join(home, ".brigadev");
	process.env.PI_CODING_AGENT_DIR = join(home, ".pi", "agent");
	uninstall = installPiStubs();
	guard = (await import("../extensions/guard.ts")).default;
});
after(() => {
	uninstall();
	for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
	Object.assign(process.env, saved);
	rmSync(dir, { recursive: true, force: true });
});

async function session(o: { child?: boolean } = {}) {
	const handlers: Record<string, Function[]> = {};
	const pi: any = {
		on: (e: string, h: Function) => (handlers[e] ??= []).push(h),
		registerCommand: () => {},
		registerShortcut: () => {},
		appendEntry: () => {},
		exec: async () => ({ stdout: "", stderr: "", code: 1 }),
	};
	const prevChild = process.env.BRIGADEV_CHILD;
	if (o.child) process.env.BRIGADEV_CHILD = "1";
	guard(pi);
	if (o.child) prevChild === undefined ? delete process.env.BRIGADEV_CHILD : (process.env.BRIGADEV_CHILD = prevChild);
	const ctx: any = {
		cwd: repo,
		hasUI: true,
		sessionManager: { getBranch: () => [] },
		ui: { confirm: async () => true, notify: () => {}, setStatus: () => {}, select: selectVia(async () => true) },
	};
	for (const h of handlers.session_start ?? []) await h({}, ctx);
	let id = 0;
	return async (toolName: string, input: Record<string, unknown>) => {
		for (const h of handlers.tool_call ?? []) {
			const r = await h({ toolName, toolCallId: String(++id), input }, ctx);
			if (r?.block) return String(r.reason);
		}
		return undefined;
	};
}

describe("guard: plan approval lines (S5)", () => {
	const doc = () => join(home, ".brigadev", "repo", "tasks", "feature.md");

	it("blocks a parent write or edit that puts an Approved: line into a feature document", async () => {
		const run = await session();
		assert.equal(await run("write", { path: doc(), content: `# F\n${RECEIPT}\n` }), PLAN_APPROVAL_BLOCK);
		assert.equal(await run("edit", { path: doc(), edits: [{ oldText: "Objective: x.", newText: `Objective: x.\n${RECEIPT}` }] }), PLAN_APPROVAL_BLOCK);
		assert.match(PLAN_APPROVAL_BLOCK, /\/brigadev:ready/);
	});

	it("lets other edits of the feature document through", async () => {
		const run = await session();
		assert.equal(await run("edit", { path: doc(), edits: [{ oldText: "- S1: a", newText: "- S1: b" }] }), undefined);
		assert.equal(await run("write", { path: doc(), content: "# F\nObjective: x.\n" }), undefined);
	});

	it("blocks a subagent too", async () => {
		const run = await session({ child: true });
		assert.equal(await run("write", { path: doc(), content: `# F\n${RECEIPT}\n` }), PLAN_APPROVAL_BLOCK);
	});

	it("does not apply outside the docs tasks/ folder", async () => {
		const run = await session();
		assert.equal(await run("write", { path: join(repo, "notes.md"), content: `${RECEIPT}\n` }), undefined);
	});
});
