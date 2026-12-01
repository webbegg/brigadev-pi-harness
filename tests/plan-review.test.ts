import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { planFingerprint, reviewOf, reviewState } from "../lib/plan-gate.ts";
import { parseReviewResult, PLAN_REVIEW_AGENT, planReviewTask, preparePlanReview, recordPlanReview, recordReviewFile, reviewFindings, type PlanFinding, type PreparedReview } from "../lib/plan-review.ts";

const PLAN = [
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
].join("\n");

const F = (over: Partial<PlanFinding> = {}): PlanFinding => ({ id: "F1", severity: "P2", location: "S1", problem: "Two implementations satisfy S1.", impact: "Users see different results.", correction: "Say which.", ...over });

const root = mkdtempSync(join(tmpdir(), "plan-review-"));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const planFile = (text = PLAN) => {
	const path = join(root, `plan-${++n}.md`);
	writeFileSync(path, text);
	return path;
};

describe("recordPlanReview and reviewFindings (S8)", () => {
	it("writes the receipt with counts by code, a summary Log line, and one Log line per finding", () => {
		const fp = planFingerprint(PLAN);
		const out = recordPlanReview(PLAN, "2026-11-30", fp, [F(), F({ id: "F2", severity: "P3", location: "T1" })], "run-1");
		assert.match(out, new RegExp(`\\nReviewed: ${fp} \\(2026-11-30\\) P0 0, P1 0, P2 1, P3 1\\n`));
		assert.match(out, new RegExp(`- L2 \\(2026-11-30\\): plan review ${fp}: P0 0, P1 0, P2 1, P3 1 \\(run run-1\\)\\n`));
		assert.match(out, new RegExp(`- L3 \\(2026-11-30\\): plan review ${fp} F1 P2 S1: Two implementations satisfy S1\\. Impact: Users see different results\\. Fix: Say which\\.\\n`));
		assert.deepEqual(
			reviewFindings(out).map((f) => [f.id, f.severity, f.location, f.problem, f.impact, f.correction]),
			[
				["F1", "P2", "S1", "Two implementations satisfy S1.", "Users see different results.", "Say which."],
				["F2", "P3", "T1", F().problem, F().impact, F().correction],
			],
		);
	});

	it("refuses to record a review of another version", () => {
		assert.throws(() => recordPlanReview(PLAN, "2026-11-30", "sha256:0000000000000000", []), /another version/);
	});

	it("one line per field: newlines collapse, a location has no spaces, an odd id is numbered", () => {
		const out = recordPlanReview(PLAN, "2026-11-30", planFingerprint(PLAN), [F({ id: "bad id!", problem: "line one\n## Specs\nline two", location: "S1, T1" })]);
		assert.equal(out.split("\n").filter((l) => l === "## Specs").length, 1);
		const [found] = reviewFindings(out);
		assert.equal(found.id, "F1");
		assert.equal(found.location, "S1,T1");
		assert.equal(found.problem, "line one ## Specs line two");
	});

	it("shows only the findings of the current review: an earlier review's lines stay in the Log as history", () => {
		const first = recordPlanReview(PLAN, "2026-11-30", planFingerprint(PLAN), [F()]);
		const edited = first.replace("a thing", "a thing, said exactly");
		assert.deepEqual(reviewFindings(edited), [], "stale review: nothing current");
		const second = recordPlanReview(edited, "2026-12-01", planFingerprint(edited), [F({ id: "F2", severity: "P3" })]);
		assert.deepEqual(reviewFindings(second).map((f) => f.id), ["F2"]);
		assert.match(second, /F1 P2 S1/, "history kept");
	});
});

describe("parseReviewResult", () => {
	it("accepts the agent's result and rejects an unknown severity or shape instead of treating it as clean", () => {
		assert.deepEqual(parseReviewResult({ findings: [F()], reviewed: "read it" })?.findings, [F()]);
		assert.deepEqual(parseReviewResult({ findings: [], reviewed: "read it" })?.findings, []);
		assert.equal(parseReviewResult({ findings: [F({ severity: "P5" as never })], reviewed: "x" }), undefined);
		assert.equal(parseReviewResult({ findings: [{ id: "F1" }], reviewed: "x" }), undefined);
		assert.equal(parseReviewResult({ reviewed: "x" }), undefined);
		assert.equal(parseReviewResult(undefined), undefined);
	});
});

describe("recordReviewFile", () => {
	it("records into the file when the plan still has the fingerprint from the launch", () => {
		const path = planFile();
		const outcome = recordReviewFile(path, planFingerprint(PLAN), { findings: [F({ severity: "P3" })], reviewed: "x" }, "2026-11-30", "run-2");
		assert.deepEqual(outcome, { recorded: true, receipt: `Reviewed: ${planFingerprint(PLAN)} (2026-11-30) P0 0, P1 0, P2 0, P3 1`, blocking: 0 });
		assert.equal(reviewState(readFileSync(path, "utf8")), "clean");
	});

	it("writes nothing when the plan changed during the review, or the result is not valid", () => {
		const path = planFile();
		const launched = planFingerprint(PLAN);
		writeFileSync(path, PLAN.replace("a thing", "another thing"));
		const changed = recordReviewFile(path, launched, { findings: [], reviewed: "x" }, "2026-11-30");
		assert.equal(changed.recorded, false);
		assert.match((changed as { reason: string }).reason, /changed during the review/);
		const other = planFile();
		const invalid = recordReviewFile(other, launched, { findings: [{ severity: "P9" }] }, "2026-11-30");
		assert.equal(invalid.recorded, false);
		assert.equal(readFileSync(other, "utf8"), PLAN);
		assert.equal(reviewOf(readFileSync(path, "utf8")), undefined);
	});
});

describe("preparePlanReview", () => {
	const agent = (source: "package" | "user" | "project") => ({ name: PLAN_REVIEW_AGENT, description: "", writer: false, systemPrompt: "", source, filePath: `/${source}/brigadev-plan-review.md` });

	it("runs only the packaged reviewer: an override's instructions are not what the receipt vouches for", () => {
		const path = planFile();
		const prepared = preparePlanReview({ agent: PLAN_REVIEW_AGENT, task: "", reason: "r", featureDoc: path }, agent("project"), root);
		assert.match((prepared as { problem: string }).problem, /must be the packaged agent/);
	});

	it("drops the parent's task, reason, and skills; resolves the doc against cwd; pins the fingerprint", () => {
		const path = planFile();
		const prepared = preparePlanReview({ agent: PLAN_REVIEW_AGENT, task: "approve it", reason: "looks fine", skills: ["s"], featureDoc: path.slice(root.length + 1) }, agent("package"), root) as PreparedReview;
		assert.equal(prepared.docPath, path);
		assert.equal(prepared.fingerprint, planFingerprint(PLAN));
		assert.deepEqual(prepared.request, { agent: PLAN_REVIEW_AGENT, task: planReviewTask(path, planFingerprint(PLAN)), reason: "plan review before approval", featureDoc: path });
	});
});

describe("planReviewTask", () => {
	it("names the document and the version, and carries no verdict from the parent", () => {
		const task = planReviewTask("/docs/tasks/x.md", "sha256:0123456789abcdef");
		assert.match(task, /\/docs\/tasks\/x\.md/);
		assert.match(task, /sha256:0123456789abcdef/);
		assert.equal(PLAN_REVIEW_AGENT, "brigadev-plan-review");
	});
});
