import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { approvePlanFile, createPlanScanner, displayPath, isPlanName, listPlans, MAX_PLAN_BYTES, PlanRefused, planSnapshot } from "../lib/plan-docs.ts";
import { approvalState, approvePlan, planFingerprint } from "../lib/plan-gate.ts";

const READY = [
	"# Ready feature",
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
].join("\n");
const NOT_READY = READY.replace("- S1: a thing. Check: `npm test`.", "- S1: a thing.");

const root = mkdtempSync(join(tmpdir(), "plan-docs-"));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
function tasksDir(files: Record<string, string> = {}): string {
	const dir = join(root, `t${++n}`, "tasks");
	mkdirSync(dir, { recursive: true });
	for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
	return dir;
}

describe("plan names", () => {
	it("are file names in tasks/: no path, no hidden file, .md only", () => {
		for (const ok of ["plan-first-workflow.md", "a.md", "x_1.2.md"]) assert.equal(isPlanName(ok), true, ok);
		for (const bad of ["../x.md", "a/b.md", ".hidden.md", "x.txt", "", "x.md/", "..md", `${"a".repeat(200)}.md`, 3]) assert.equal(isPlanName(bad), false, String(bad));
	});
});

describe("planSnapshot", () => {
	it("carries the text, the title, the gate, the fingerprint, and the approval state", () => {
		const snap = planSnapshot("x.md", "/d/x.md", READY, 5);
		assert.equal(snap.title, "Ready feature");
		assert.equal(snap.text, READY);
		assert.equal(snap.gate.ok, true);
		assert.equal(snap.fingerprint, planFingerprint(READY));
		assert.deepEqual(snap.approval, { state: "missing" });
		const approved = planSnapshot("x.md", "/d/x.md", approvePlan(READY, "2026-11-30"), 5);
		assert.deepEqual(approved.approval, { state: "current", fingerprint: planFingerprint(READY), date: "2026-11-30" });
		const failing = planSnapshot("x.md", "/d/x.md", NOT_READY, 5);
		assert.equal(failing.gate.ok, false);
		assert.deepEqual(failing.gate.checks.find((c) => !c.ok)?.problems, ["S1 has no Check:"]);
	});

	it("shows the path with the home folder as ~", () => {
		assert.equal(displayPath("/home/u/.brigadev/r/tasks/x.md", "/home/u"), "~/.brigadev/r/tasks/x.md");
		assert.equal(displayPath("/home/user2/x.md", "/home/u"), "/home/user2/x.md");
		assert.equal(displayPath("/tmp/x.md", "/home/u"), "/tmp/x.md");
	});

	it("leaves the text out of a document over the size cap, gate kept", () => {
		const big = READY.replace("## Log", `${"x".repeat(MAX_PLAN_BYTES)}\n\n## Log`);
		const snap = planSnapshot("big.md", "/d/big.md", big, 1);
		assert.equal(snap.text, undefined);
		assert.equal(snap.tooLarge, true);
		assert.equal(typeof snap.gate.ok, "boolean");
	});
});

describe("listPlans and the scanner", () => {
	it("lists plan files newest first; a missing folder is empty", () => {
		const dir = tasksDir({ "old.md": READY, "new.md": READY, "notes.txt": "x", ".draft.md": READY });
		utimesSync(join(dir, "old.md"), 1000, 1000);
		utimesSync(join(dir, "new.md"), 2000, 2000);
		assert.deepEqual(listPlans(dir).map((p) => p.id), ["new.md", "old.md"]);
		assert.deepEqual(listPlans(join(dir, "nope")), []);
	});

	it("reports new and changed plans once, and removed ones", () => {
		const dir = tasksDir({ "a.md": READY });
		const scanner = createPlanScanner(dir);
		assert.deepEqual(scanner.scan().map((e) => e.id), ["a.md"]);
		assert.deepEqual(scanner.scan(), [], "nothing changed");
		writeFileSync(join(dir, "a.md"), NOT_READY);
		utimesSync(join(dir, "a.md"), 3000, 3000);
		const changed = scanner.scan();
		assert.equal(changed.length, 1);
		assert.equal((changed[0] as { gate: { ok: boolean } }).gate.ok, false);
		rmSync(join(dir, "a.md"));
		assert.deepEqual(scanner.scan(), [{ id: "a.md", removed: true }]);
		assert.deepEqual(scanner.scan(), []);
	});
});

describe("approvePlanFile (the web UI's Approve)", () => {
	it("writes the receipt and a Log line naming the web UI when the fingerprint is the one shown", () => {
		const dir = tasksDir({ "a.md": READY });
		const result = approvePlanFile(dir, "a.md", planFingerprint(READY), "2026-11-30");
		const text = readFileSync(join(dir, "a.md"), "utf8");
		assert.equal(result.fingerprint, planFingerprint(READY));
		assert.equal(approvalState(text), "current");
		assert.match(text, /^Approved: sha256:[0-9a-f]{16} \(2026-11-30\)$/m);
		assert.match(text, /^- L2 \(2026-11-30\): approved plan sha256:[0-9a-f]{16} \(web UI\)$/m);
	});

	it("refuses a plan that changed since it was shown, and writes nothing", () => {
		const dir = tasksDir({ "a.md": READY.replace("a thing", "another thing") });
		assert.throws(() => approvePlanFile(dir, "a.md", planFingerprint(READY), "2026-11-30"), (e: Error) => e instanceof PlanRefused && /changed since the page showed it/.test(e.message));
		assert.equal(approvalState(readFileSync(join(dir, "a.md"), "utf8")), "missing");
	});

	it("refuses a plan that fails the gate, one already approved, and a name that is not a plan", () => {
		const dir = tasksDir({ "bad.md": NOT_READY, "done.md": approvePlan(READY, "2026-11-29") });
		assert.throws(() => approvePlanFile(dir, "bad.md", planFingerprint(NOT_READY), "2026-11-30"), /does not pass the ready gate: specs checked/);
		assert.throws(() => approvePlanFile(dir, "done.md", planFingerprint(READY), "2026-11-30"), /already approved/);
		assert.throws(() => approvePlanFile(dir, "../bad.md", planFingerprint(NOT_READY), "2026-11-30"), PlanRefused);
		assert.throws(() => approvePlanFile(dir, "missing.md", planFingerprint(READY), "2026-11-30"), /cannot read missing.md/);
		assert.throws(() => approvePlanFile(dir, "bad.md", "sha256:xyz", "2026-11-30"), PlanRefused);
	});

	it("re-approves a stale plan (edited after its approval)", () => {
		const edited = approvePlan(READY, "2026-11-29").replace("a thing", "a better thing");
		const dir = tasksDir({ "a.md": edited });
		assert.equal(approvalState(edited), "stale");
		approvePlanFile(dir, "a.md", planFingerprint(edited), "2026-11-30");
		const text = readFileSync(join(dir, "a.md"), "utf8");
		assert.equal(approvalState(text), "current");
		assert.equal(text.match(/^Approved:/gm)?.length, 1, "the old receipt is replaced");
	});
});
