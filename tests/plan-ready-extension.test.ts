import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import readyExtension from "../extensions/plan-ready.ts";
import { approvalState, approvePlan, planFingerprint } from "../lib/plan-gate.ts";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";
import { withReview } from "./helpers/plan.ts";

const READY = withReview([
	"# Feature",
	"Objective: x. Branch: `feat/x`. Delivery: single PR. Tests: `npm test`.",
	"",
	"## Specs",
	"- S1: a thing. Check: `npm test`.",
	"",
	"## Tasks",
	"- T1 [S1] inline: one deps: none done: `npm test` — pending",
	"",
	"## Log",
	'- L1 (2026-11-30): "build x"',
	"",
].join("\n"));
const NOT_READY = READY.replace("- T1 [S1]", "- T1 [S2]");

describe("/brigadev:ready (S3)", () => {
	const saved = process.env.BRIGADEV_HOME;
	const savedChild = process.env.BRIGADEV_CHILD;
	let root: string;
	let cwd: string;
	let tasks: string;

	before(() => {
		root = mkdtempSync(join(tmpdir(), "brigadev-ready-"));
		cwd = join(root, "demo");
		mkdirSync(cwd);
		tasks = join(root, "home", "demo", "tasks");
		process.env.BRIGADEV_HOME = join(root, "home");
		delete process.env.BRIGADEV_CHILD;
	});
	after(() => {
		if (saved === undefined) delete process.env.BRIGADEV_HOME;
		else process.env.BRIGADEV_HOME = saved;
		if (savedChild !== undefined) process.env.BRIGADEV_CHILD = savedChild;
		rmSync(root, { recursive: true, force: true });
	});
	beforeEach(() => {
		rmSync(tasks, { recursive: true, force: true });
		mkdirSync(tasks, { recursive: true });
	});

	const put = (name: string, text: string) => {
		const path = join(tasks, name);
		writeFileSync(path, text);
		return path;
	};
	const run = async (args: string, options: { hasUI?: boolean; confirm?: boolean | ((path: string) => boolean); pick?: (choices: string[]) => string | undefined } = {}) => {
		const pi = createFakePi();
		readyExtension(pi as never);
		const ctx = createFakeCtx({ cwd, hasUI: options.hasUI ?? true });
		const asked: Array<{ kind: string; title: string; body: unknown }> = [];
		Object.assign(ctx.ui as object, {
			// The doc pick list, or the approval card (one-gesture S4): its body is the notification shown just before the choice.
			select: async (title: string, choices: string[]) => {
				if (title === "Which plan?") return (asked.push({ kind: "select", title, body: choices }), options.pick?.(choices));
				const card = ctx.notifications.at(-1)?.message ?? "";
				asked.push({ kind: "card", title, body: card });
				assert.deepEqual(choices, ["Approve", "Request changes", "Not now"]);
				const yes = typeof options.confirm === "function" ? options.confirm(card) : (options.confirm ?? false);
				return yes ? "Approve" : "Not now";
			},
			confirm: async (title: string, body: string) => (asked.push({ kind: "confirm", title, body }), false),
		});
		await pi.commands.get("brigadev:ready").handler(args, ctx);
		return { pi, asked, text: ctx.notifications.map((n) => n.message).join("\n"), types: ctx.notifications.map((n) => n.type) };
	};

	it("registers the command and the approval card's two hooks, and no tool the agent could call", async () => {
		put("a.md", READY);
		const { pi } = await run("a", { confirm: false });
		assert.equal(pi.tools.size, 0);
		assert.deepEqual([...pi.handlers.keys()].sort(), ["agent_settled", "session_start"]);
		assert.deepEqual([...pi.commands.keys()], ["brigadev:ready"]);
	});

	it("a failing gate shows the checklist and writes nothing", async () => {
		const path = put("a.md", NOT_READY);
		const { asked, text, types } = await run("a");
		assert.equal(asked.length, 0);
		assert.match(text, /✗ specs resolve: T1 links S2, which is not under ## Specs/);
		assert.match(text, /✗ specs covered: S1 has no ticket/);
		assert.match(text, /✓ runnable/);
		assert.ok(types.includes("warning"));
		assert.equal(readFileSync(path, "utf8"), NOT_READY);
	});

	it("shows the approval card once, with the fingerprint and the specs; Not now writes nothing", async () => {
		const path = put("a.md", READY);
		const { asked, text } = await run("a.md", { confirm: false });
		assert.equal(asked.length, 1);
		assert.equal(asked[0].kind, "card");
		assert.equal(asked[0].title, 'Approve "Feature"?');
		assert.match(String(asked[0].body), /S1: a thing\./);
		assert.doesNotMatch(String(asked[0].body), /✓ runnable/, "a passing gate shows the card, not the checklist");
		assert.match(String(asked[0].body), new RegExp(planFingerprint(READY)));
		assert.match(String(asked[0].body), /brigadev-runner start/);
		assert.match(text, /not approved/i);
		assert.equal(readFileSync(path, "utf8"), READY);
	});

	it("approved: writes the receipt and a Log line, then shows how to run it", async () => {
		const path = put("a.md", READY);
		const { text } = await run("a", { confirm: true });
		const written = readFileSync(path, "utf8");
		assert.equal(approvalState(written), "current");
		assert.match(written, /\n- L2 \(\d{4}-\d{2}-\d{2}\): approved plan sha256:/);
		assert.match(text, new RegExp(`Approved ${planFingerprint(READY)}`));
		assert.match(text, /brigadev-runner start .*a\.md/);
		assert.match(text, /feat\/x/);
	});

	it("an already current approval is reported, not asked again", async () => {
		const approved = approvePlan(READY, "2026-11-30");
		put("a.md", approved);
		const { asked, text } = await run("a");
		assert.equal(asked.length, 0);
		assert.match(text, /already approved .*2026-11-30/i);
	});

	it("a stale approval is shown and asked again", async () => {
		// Edited after its approval, then reviewed again: the approval is stale, the gate passes.
		const path = put("a.md", withReview(approvePlan(READY, "2026-11-30").replace("a thing", "a thing, now")));
		const { asked } = await run("a", { confirm: true });
		assert.match(String(asked[0].body), /stale/);
		assert.equal(approvalState(readFileSync(path, "utf8")), "current");
	});

	it("refuses when the doc changed while the confirm was open", async () => {
		const path = put("a.md", READY);
		const edited = READY.replace("a thing", "a changed thing");
		const { text } = await run("a", { confirm: () => (writeFileSync(path, edited), true) });
		assert.match(text, /changed while/);
		assert.equal(readFileSync(path, "utf8"), edited);
	});

	it("without a UI prints the checklist and writes nothing", async () => {
		const path = put("a.md", READY);
		const { asked, text } = await run("a", { hasUI: false });
		assert.equal(asked.length, 0);
		assert.match(text, /✓ specs covered/);
		assert.match(text, /no UI/);
		assert.equal(readFileSync(path, "utf8"), READY);
	});

	it("without an argument offers the docs under tasks/, newest first", async () => {
		const old = put("old.md", READY);
		put("new.md", NOT_READY);
		utimesSync(old, new Date(2020, 0, 1), new Date(2020, 0, 1));
		const { asked } = await run("", { pick: (choices) => choices[1], confirm: false });
		assert.deepEqual(asked[0].body, ["new.md", "old.md"]);
		assert.equal(asked[1].kind, "card");
		assert.match(String(asked[1].body), /old\.md/);
	});

	it("takes a path relative to the cwd", async () => {
		const elsewhere = join(cwd, "plan.md");
		writeFileSync(elsewhere, READY);
		await run("./plan.md", { confirm: true });
		assert.equal(approvalState(readFileSync(elsewhere, "utf8")), "current");
	});

	it("says so when there is no doc", async () => {
		const missing = await run("nope");
		assert.match(missing.text, /cannot read/);
		const none = await run("");
		assert.match(none.text, /no feature documents/i);
	});
});
