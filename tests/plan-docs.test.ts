import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { approvePlanFile, displayPath, isPlanName, MAX_PLAN_BYTES, PlanRefused } from "../lib/plan-docs.ts";
import { approvalState, approvePlan, planFingerprint } from "../lib/plan-gate.ts";
import { withReview } from "./helpers/plan.ts";

const READY = withReview([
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
].join("\n"));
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

describe("displayPath", () => {
	it("shows the path with the home folder as ~", () => {
		assert.equal(displayPath("/home/u/.brigadev/r/tasks/x.md", "/home/u"), "~/.brigadev/r/tasks/x.md");
		assert.equal(displayPath("/home/user2/x.md", "/home/u"), "/home/user2/x.md");
		assert.equal(displayPath("/tmp/x.md", "/home/u"), "/tmp/x.md");
	});
});

describe("approvePlanFile (approval by file name, for the grill's Approve: grill-planning D4)", () => {
	it("a tasks folder that is itself a symlink (docs kept elsewhere) works", () => {
		const real = tasksDir({ "a.md": READY });
		const linked = join(root, `linked-${++n}`);
		symlinkSync(real, linked);
		approvePlanFile(linked, "a.md", planFingerprint(READY), "2026-11-30");
		assert.equal(approvalState(readFileSync(join(real, "a.md"), "utf8")), "current");
	});

	it("a plan shown at its size and grown past the cap before Approve is refused", () => {
		const dir = tasksDir({ "a.md": READY });
		const grown = READY.replace("## Log", `${"x".repeat(MAX_PLAN_BYTES)}\n\n## Log`);
		writeFileSync(join(dir, "a.md"), grown);
		assert.throws(() => approvePlanFile(dir, "a.md", planFingerprint(grown), "2026-11-30"), /too large/);
	});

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
		assert.throws(() => approvePlanFile(dir, "missing.md", planFingerprint(READY), "2026-11-30"), /missing.md is not a plan file/);
		assert.throws(() => approvePlanFile(dir, "bad.md", "sha256:xyz", "2026-11-30"), PlanRefused);
	});

	it("refuses a symlink, a plan too large for the view, and a spelling that is not the listed name", () => {
		const dir = tasksDir({ "plan.md": READY, "big.md": READY.replace("## Log", `${"x".repeat(MAX_PLAN_BYTES)}\n\n## Log`) });
		const outside = join(dir, "..", "outside.md");
		writeFileSync(outside, READY);
		symlinkSync(outside, join(dir, "link.md"));
		assert.throws(() => approvePlanFile(dir, "link.md", planFingerprint(READY), "2026-11-30"), /not a plan file/);
		assert.equal(readFileSync(outside, "utf8"), READY, "the link's target is untouched");
		const big = readFileSync(join(dir, "big.md"), "utf8");
		assert.throws(() => approvePlanFile(dir, "big.md", planFingerprint(big), "2026-11-30"), /too large .* \/brigadev:ready/);
		assert.throws(() => approvePlanFile(dir, "PLAN.md", planFingerprint(READY), "2026-11-30"), /not a plan file/, "another spelling (a case-insensitive filesystem would open plan.md)");
		assert.equal(approvalState(readFileSync(join(dir, "plan.md"), "utf8")), "missing");
	});

	it("refuses when another process edits the plan between the read and the write, and keeps that edit", () => {
		const dir = tasksDir({ "a.md": READY });
		const edited = `${READY}<!-- edited meanwhile -->\n`;
		assert.throws(() => approvePlanFile(dir, "a.md", planFingerprint(READY), "2026-11-30", { afterRead: () => writeFileSync(join(dir, "a.md"), edited) }), /changed while it was being approved/);
		assert.equal(readFileSync(join(dir, "a.md"), "utf8"), edited);
	});

	it("re-approves a stale plan (edited after its approval)", () => {
		const edited = withReview(approvePlan(READY, "2026-11-29").replace("a thing", "a better thing"));
		const dir = tasksDir({ "a.md": edited });
		assert.equal(approvalState(edited), "stale");
		approvePlanFile(dir, "a.md", planFingerprint(edited), "2026-11-30");
		const text = readFileSync(join(dir, "a.md"), "utf8");
		assert.equal(approvalState(text), "current");
		assert.equal(text.match(/^Approved:/gm)?.length, 1, "the old receipt is replaced");
	});
});
