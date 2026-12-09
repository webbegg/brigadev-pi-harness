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

describe("/brigadev:ready (grill-planning S2, S3)", () => {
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
	const run = async (args: string, options: { hasUI?: boolean; confirm?: boolean | ((body: string) => boolean); pick?: (choices: string[]) => string | undefined } = {}) => {
		const pi = createFakePi();
		readyExtension(pi as never);
		const ctx = createFakeCtx({ cwd, hasUI: options.hasUI ?? true });
		const asked: Array<{ kind: string; title: string; body: unknown }> = [];
		Object.assign(ctx.ui as object, {
			select: async (title: string, choices: string[]) => (asked.push({ kind: "select", title, body: choices }), options.pick?.(choices)),
			confirm: async (title: string, body: string) => {
				asked.push({ kind: "confirm", title, body });
				return typeof options.confirm === "function" ? options.confirm(body) : (options.confirm ?? false);
			},
		});
		await pi.commands.get("brigadev:ready").handler(args, ctx);
		return { pi, asked, text: ctx.notifications.map((n) => n.message).join("\n"), types: ctx.notifications.map((n) => n.type) };
	};

	it("registers only the command: no event hook (no card after a review) and no tool the agent could call (S2)", async () => {
		put("a.md", READY);
		const { pi } = await run("a", { confirm: false });
		assert.equal(pi.tools.size, 0);
		assert.equal(pi.handlers.size, 0);
		assert.deepEqual([...pi.commands.keys()], ["brigadev:ready", "brigadev:autoapprove"]);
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

	it("asks one confirm whose body is the one-line summary; no writes nothing (S3)", async () => {
		const path = put("a.md", READY);
		const { asked, text } = await run("a.md", { confirm: false });
		assert.equal(asked.length, 1);
		assert.equal(asked[0].kind, "confirm");
		assert.equal(asked[0].title, 'Approve "Feature"?');
		const body = String(asked[0].body);
		assert.match(body, new RegExp(`^Plan: Feature · .*a\\.md · ${planFingerprint(READY)} · 1 specs?, 1 tickets? · review P0 0, P1 0, P2 0, P3 0`));
		assert.match(body, /brigadev-runner start/);
		assert.doesNotMatch(body, /✓ runnable/, "a passing gate shows the summary, not the checklist");
		assert.match(text, /not approved/i);
		assert.equal(readFileSync(path, "utf8"), READY);
	});

	it("shows each (allow) decision whole in the confirm", async () => {
		put("a.md", withReview(READY.replace("## Tasks", "## Decisions\n- D1 (allow): `npm run db:reset` resets the test db.\n\n## Tasks")));
		const { asked } = await run("a", { confirm: false });
		assert.match(String(asked[0].body), /D1: `npm run db:reset` resets the test db\./);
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

	it("without an argument offers the docs under tasks/, newest first, cleaned of terminal controls", async () => {
		const old = put("old.md", READY);
		put("new.md", NOT_READY);
		utimesSync(old, new Date(2020, 0, 1), new Date(2020, 0, 1));
		const { asked } = await run("", { pick: (choices) => choices[1], confirm: false });
		assert.deepEqual(asked[0].body, ["new.md", "old.md"]);
		assert.equal(asked[1].kind, "confirm");
		assert.match(String(asked[1].body), /old\.md/);
	});

	it("a path or file name with terminal controls is shown as markers in every message", async () => {
		const path = put("x\u001b]0;t\u0007.md", READY);
		const shown = await run("", { pick: (choices) => choices[0], confirm: true });
		assert.match(String(shown.asked[0].body), /x\\x1b\]0;t\\x07\.md/);
		assert.doesNotMatch(shown.text + String(shown.asked[1].body) + String(shown.asked[1].title), /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
		assert.equal(approvalState(readFileSync(path, "utf8")), "current");
	});

	it("two file names that clean to the same label are told apart in the picker, and each pick approves its own file (round 1, R4-001)", async () => {
		const real = put("c\u001b.md", withReview(READY.replace("# Feature", "# REAL")));
		const literal = put("c\\x1b.md", withReview(READY.replace("# Feature", "# LITERAL")));
		utimesSync(literal, new Date(2020, 0, 1), new Date(2020, 0, 1));
		const first = await run("", { pick: (choices) => choices[1], confirm: true });
		const labels = first.asked[0].body as string[];
		assert.equal(new Set(labels).size, 2, `distinct labels: ${JSON.stringify(labels)}`);
		assert.equal(first.asked.length, 2, first.text);
		assert.equal(first.asked[1].title, 'Approve "LITERAL"?');
		assert.equal(approvalState(readFileSync(literal, "utf8")), "current");
		assert.equal(approvalState(readFileSync(real, "utf8")), "missing");
	});

	it("a pick that is not one of the labels does nothing", async () => {
		const path = put("a.md", READY);
		const { asked } = await run("", { pick: () => "something else", confirm: true });
		assert.equal(asked.length, 1);
		assert.equal(readFileSync(path, "utf8"), READY);
	});

	it("a confirm dialog that fails approves nothing and says so (round 1)", async () => {
		const path = put("a.md", READY);
		const { text } = await run("a", { confirm: () => { throw new Error("dialog died"); } });
		assert.match(text, /Not approved: the confirm failed \(dialog died\)/);
		assert.equal(readFileSync(path, "utf8"), READY);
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

describe("/brigadev:autoapprove (plan-auto-approve S4)", () => {
	const savedDir = process.env.PI_CODING_AGENT_DIR;
	const savedChild = process.env.BRIGADEV_CHILD;
	let root: string;
	let settingsFile: string;

	before(() => {
		root = mkdtempSync(join(tmpdir(), "brigadev-autoapprove-"));
		process.env.PI_CODING_AGENT_DIR = join(root, "agent");
		settingsFile = join(root, "agent", "brigadev.json");
		delete process.env.BRIGADEV_CHILD;
	});
	after(() => {
		if (savedDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedDir;
		if (savedChild !== undefined) process.env.BRIGADEV_CHILD = savedChild;
		rmSync(root, { recursive: true, force: true });
	});
	beforeEach(() => {
		mkdirSync(join(root, "agent"), { recursive: true });
		writeFileSync(settingsFile, JSON.stringify({ defaultMode: "yolo" }));
	});

	const saved = () => JSON.parse(readFileSync(settingsFile, "utf8"));
	const run = async (args: string, entries: Array<{ type: string; data: unknown }> = []) => {
		const pi = createFakePi();
		readyExtension(pi as never);
		pi.entries.push(...entries);
		const ctx = createFakeCtx({ cwd: root, pi });
		const before = pi.entries.length;
		await pi.commands.get("brigadev:autoapprove").handler(args, ctx);
		return { appended: pi.entries.slice(before), text: ctx.notifications.map((n) => n.message).join("\n"), types: ctx.notifications.map((n) => n.type) };
	};
	const entry = (on: boolean) => ({ type: "brigadev-plan-auto", data: { on } });

	it("on and off set only this session", async () => {
		const on = await run("on");
		assert.deepEqual(on.appended, [entry(true)]);
		assert.match(on.text, /on for this session/);
		const off = await run(" off ");
		assert.deepEqual(off.appended, [entry(false)]);
		assert.match(off.text, /off for this session/);
		assert.deepEqual(saved(), { defaultMode: "yolo" });
	});

	it("always and never save plans.autoApprove, keep the other settings, and set this session the same way", async () => {
		const always = await run("always");
		assert.deepEqual(saved(), { defaultMode: "yolo", plans: { autoApprove: true } });
		assert.deepEqual(always.appended, [entry(true)]);
		assert.match(always.text, /every session/);
		const never = await run("never");
		assert.deepEqual(saved(), { defaultMode: "yolo", plans: { autoApprove: false } });
		assert.deepEqual(never.appended, [entry(false)]);
		assert.match(never.text, /never offered/);
	});

	it("status (and no argument) shows this session's choice and the saved default, and changes nothing", async () => {
		const fresh = await run("");
		assert.deepEqual(fresh.appended, []);
		assert.match(fresh.text, /This session: not chosen/);
		assert.match(fresh.text, /Saved default: not set \(offered on the first clean plan\)/);
		await run("always");
		const status = await run("status", [entry(true), entry(false)]);
		assert.deepEqual(status.appended, []);
		assert.match(status.text, /This session: off/);
		assert.match(status.text, /Saved default: always/);
	});

	it("any other argument shows the usage and changes nothing", async () => {
		const bad = await run("yes please");
		assert.deepEqual(bad.appended, []);
		assert.match(bad.text, /Usage: \/brigadev:autoapprove \[on\|off\|always\|never\|status\]/);
		assert.ok(bad.types.includes("warning"));
		assert.deepEqual(saved(), { defaultMode: "yolo" });
	});
});
