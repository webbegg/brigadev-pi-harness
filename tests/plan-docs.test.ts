import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { approvePlanFile, createPlanScanner, displayPath, isPlanName, listPlans, MAX_PLAN_BYTES, PlanRefused, planSnapshot } from "../lib/plan-docs.ts";
import { approvalState, approvePlan, planFingerprint } from "../lib/plan-gate.ts";
import { withReview } from "./helpers/plan.ts";
import { recordPlanReview } from "../lib/plan-review.ts";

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

	it("carries the plan review's state and, for this version only, its findings (S8)", () => {
		assert.deepEqual(planSnapshot("x.md", "/d/x.md", READY, 5).review, { state: "clean", fingerprint: planFingerprint(READY), date: "2026-11-30", counts: { P0: 0, P1: 0, P2: 0, P3: 0 } });
		const finding = { id: "F1", severity: "P2" as const, location: "S1", problem: "two readings", impact: "wrong", correction: "pick one" };
		const blocked = recordPlanReview(READY, "2026-12-01", planFingerprint(READY), [finding]);
		const snap = planSnapshot("x.md", "/d/x.md", blocked, 5);
		assert.equal(snap.review.state, "blocking");
		assert.deepEqual(snap.findings, [finding]);
		const edited = planSnapshot("x.md", "/d/x.md", blocked.replace("a thing", "a single thing"), 5);
		assert.equal(edited.review.state, "stale");
		assert.deepEqual(edited.findings, [], "an earlier version's findings are history, not open");
	});

	it("is active with open tickets, or when not approved and changed in the last 14 days; finished history is not (one-gesture S5)", () => {
		const now = Date.parse("2026-12-01T12:00:00Z");
		const day = 24 * 3600 * 1000;
		const done = approvePlan(READY, "2026-11-30").replace(" — pending", " — done abc123");
		assert.equal(planSnapshot("x.md", "/d/x.md", READY, now - 400 * day, now).active, true, "an open ticket, however old");
		assert.equal(planSnapshot("x.md", "/d/x.md", READY.replace(" — pending", " — blocked needs you"), now - 400 * day, now).active, true);
		assert.equal(planSnapshot("x.md", "/d/x.md", done, now - 400 * day, now).active, false, "every ticket finished");
		assert.equal(planSnapshot("x.md", "/d/x.md", done, now - day, now).active, false, "finished and approved, even when recent");
		const unapprovedDone = READY.replace(" — pending", " — done abc123");
		assert.equal(planSnapshot("x.md", "/d/x.md", unapprovedDone, now - day, now).active, true, "recent and not approved");
		assert.equal(planSnapshot("x.md", "/d/x.md", unapprovedDone, now - 15 * day, now).active, false, "old, finished, never approved: history");
		// B1: a ticket line with no status tail, or one the parser does not know, is not an open ticket (S5 names pending, in_progress, blocked).
		for (const tail of ["", " — completed", " — credential lock"]) {
			const old = READY.replace(" — pending", tail);
			assert.equal(planSnapshot("x.md", "/d/x.md", old, now - 30 * day, now).active, false, JSON.stringify(tail));
		}
	});

	it("carries the approval card's text when the gate passes, and none when it fails (one-gesture S5)", () => {
		const card = planSnapshot("x.md", "/d/x.md", READY, 5).card;
		assert.match(String(card), /Plan: Ready feature/);
		assert.match(String(card), /S1: a thing\./);
		assert.equal(planSnapshot("x.md", "/d/x.md", NOT_READY, 5).card, undefined);
	});

	it("shows the path with the home folder as ~", () => {
		assert.equal(displayPath("/home/u/.brigadev/r/tasks/x.md", "/home/u"), "~/.brigadev/r/tasks/x.md");
		assert.equal(displayPath("/home/user2/x.md", "/home/u"), "/home/user2/x.md");
		assert.equal(displayPath("/tmp/x.md", "/home/u"), "/tmp/x.md");
	});

	it("a document over the size cap carries no text, no fingerprint, and a failing gate", () => {
		const big = READY.replace("## Log", `${"x".repeat(MAX_PLAN_BYTES)}\n\n## Log`);
		const snap = planSnapshot("big.md", "/d/big.md", big, 1);
		assert.equal(snap.text, undefined);
		assert.equal(snap.tooLarge, true);
		assert.equal(snap.gate.ok, false);
		assert.equal(snap.fingerprint, "");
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

	it("sees an atomic rewrite that keeps the size and the mtime (a new inode)", () => {
		const dir = tasksDir({ "a.md": READY });
		const scanner = createPlanScanner(dir);
		scanner.scan();
		const before = statSync(join(dir, "a.md"));
		const same = READY.replace("a thing", "b thing");
		writeFileSync(join(dir, ".tmp"), same);
		utimesSync(join(dir, ".tmp"), before.atime, before.mtime);
		renameSync(join(dir, ".tmp"), join(dir, "a.md"));
		const changed = scanner.scan();
		assert.equal(changed.length, 1);
		assert.match((changed[0] as { text: string }).text, /b thing/);
	});

	it("lists a plan over the size cap without reading it", () => {
		const dir = tasksDir({ "big.md": "x".repeat(MAX_PLAN_BYTES + 1) });
		const [snap] = createPlanScanner(dir).scan() as Array<{ tooLarge?: boolean; text?: string }>;
		assert.equal(snap.tooLarge, true);
		assert.equal(snap.text, undefined);
	});

	it("a symlink in tasks/ is not a plan: not listed, not read", () => {
		const dir = tasksDir();
		const outside = join(dir, "..", "outside.md");
		writeFileSync(outside, READY);
		symlinkSync(outside, join(dir, "link.md"));
		assert.deepEqual(listPlans(dir), []);
		assert.deepEqual(createPlanScanner(dir).scan(), []);
	});

	it("a tasks folder that is itself a symlink (docs kept elsewhere) works: listed, scanned, approved", () => {
		const real = tasksDir({ "a.md": READY });
		const linked = join(root, `linked-${++n}`);
		symlinkSync(real, linked);
		assert.deepEqual(listPlans(linked).map((p) => p.id), ["a.md"]);
		assert.equal(createPlanScanner(linked).scan().length, 1);
		approvePlanFile(linked, "a.md", planFingerprint(READY), "2026-11-30");
		assert.equal(approvalState(readFileSync(join(real, "a.md"), "utf8")), "current");
	});

	it("a plan shown at its size and grown past the cap before Approve is refused", () => {
		const dir = tasksDir({ "a.md": READY });
		const grown = READY.replace("## Log", `${"x".repeat(MAX_PLAN_BYTES)}\n\n## Log`);
		writeFileSync(join(dir, "a.md"), grown);
		assert.throws(() => approvePlanFile(dir, "a.md", planFingerprint(grown), "2026-11-30"), /too large/);
	});

	it("forget() removes every plan it reported, for a view that leaves the folder", () => {
		const dir = tasksDir({ "a.md": READY, "b.md": READY });
		const scanner = createPlanScanner(dir);
		scanner.scan();
		assert.deepEqual(scanner.forget().map((e) => e.id).sort(), ["a.md", "b.md"]);
		assert.deepEqual(scanner.forget(), []);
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
