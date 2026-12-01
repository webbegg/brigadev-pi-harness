import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { approvalOf, approvalState, approvePlan, planFingerprint, readyGate, reviewOf, reviewState, runnableProblems } from "../lib/plan-gate.ts";
import { recordPlanReview, type PlanFinding } from "../lib/plan-review.ts";

const HEADER = "# Feature\nObjective: x. Branch: `feat/x`. Delivery: single PR. Tests: `npm test`.";

function doc(specs: string[], tickets: string[], extra = ""): string {
	return [HEADER, extra, "", "## Specs", ...specs, "", "## Tasks", ...tickets, "", "## Log", '- L1 (2026-11-30): "build x"', ""].filter((line, i) => !(i === 1 && line === "")).join("\n");
}

const SPECS = ["- S1: a thing. Check: `npm test`.", "- S2: another. Check: `npm test -- b`."];
const TICKETS = ["- T1 [S1] inline: one deps: none done: `npm test` — pending", "- T2 [S2] inline: two deps: T1 done: `npm test -- b` — pending"];
/** The plan with a clean review of this version (or one with `findings`), as the plan review records it. */
const reviewed = (text: string, findings: PlanFinding[] = []) => recordPlanReview(text, "2026-11-30", planFingerprint(text), findings);
const finding = (severity: PlanFinding["severity"], id = "F1"): PlanFinding => ({ id, severity, location: "S1", problem: "p", impact: "i", correction: "c" });
const failing = (text: string) => Object.fromEntries(readyGate(text).checks.filter((c) => !c.ok).map((c) => [c.name, c.problems]));

describe("readyGate (S1)", () => {
	it("passes a plan whose specs resolve, have checks, and are covered", () => {
		const gate = readyGate(reviewed(doc(SPECS, TICKETS)));
		assert.equal(gate.ok, true, JSON.stringify(gate.checks));
		assert.deepEqual(
			gate.checks.map((c) => c.name),
			["runnable", "specs", "specs resolve", "specs checked", "specs covered", "reviewed"],
		);
	});

	it("keeps the runner's rules: observable done, unpaired reproduction, missing Log", () => {
		const text = doc(SPECS, ["- T1 [S1] inline: one deps: none done: it looks right — pending", "- T2 [S2] inline: two deps: none done: `! npm test` — pending"]);
		const problems = failing(text).runnable;
		assert.ok(problems.includes("T1 done: is not a command"), problems.join("; "));
		assert.ok(problems.some((p) => p.startsWith("T2 reproduces with `npm test`")), problems.join("; "));
		assert.ok(runnableProblems(text.replace("## Log", "## Notes")).includes("the document has no ## Log section"));
	});

	it("names a ticket spec that is not under ## Specs", () => {
		assert.deepEqual(failing(doc(SPECS, [...TICKETS, "- T3 [S1,S9] inline: three deps: none done: `x` — pending"]))["specs resolve"], ["T3 links S9, which is not under ## Specs"]);
	});

	it("accepts `all` and ranges as links", () => {
		const gate = readyGate(reviewed(doc([...SPECS, "- S3: third. Check: `c`."], ["- T1 [S1–S2] inline: one deps: none done: `a` — pending", "- T2 [all] inline: two deps: none done: `b` — pending"])));
		assert.equal(gate.ok, true, JSON.stringify(gate.checks));
	});

	it("reads spec lines with a qualifier before the colon: `- S1 (assumption):`, `- S2 [D1]:`", () => {
		const gate = readyGate(reviewed(doc(["- S1 (assumption): a thing. Check: `npm test`.", "- S2 [D1]: another. Check: `npm test -- b`."], TICKETS)));
		assert.equal(gate.ok, true, JSON.stringify(gate.checks));
	});

	it("names a spec without Check:", () => {
		assert.deepEqual(failing(doc(["- S1: a thing.", SPECS[1]], TICKETS))["specs checked"], ["S1 has no Check:"]);
	});

	it("names a spec no live ticket covers; a dropped ticket does not count", () => {
		const text = doc(SPECS, [TICKETS[0], "- T2 [S2] inline: two deps: T1 done: `b` — dropped obsolete"]);
		assert.deepEqual(failing(text)["specs covered"], ["S2 has no ticket"]);
	});

	it("fails a plan without specs", () => {
		assert.deepEqual(failing(doc([], ["- T1 [S1] inline: one deps: none done: `a` — pending"])).specs, ["## Specs lists no S#"]);
	});
});

describe("planFingerprint and approval (S2)", () => {
	const base = doc(SPECS, TICKETS);

	it("is stable and shaped sha256:<16 hex>", () => {
		assert.match(planFingerprint(base), /^sha256:[0-9a-f]{16}$/);
		assert.equal(planFingerprint(base), planFingerprint(base));
	});

	it("ignores ticket status and notes, the Log, and the Approved line", () => {
		const fp = planFingerprint(base);
		const statusChanged = base.replace("— pending\n- T2", "— done abc123 (`npm test` passed)\n- T2");
		assert.equal(planFingerprint(statusChanged), fp);
		assert.equal(planFingerprint(`${base}- L2 (2026-12-01): more\n`), fp);
		assert.equal(planFingerprint(approvePlan(base, "2026-11-30")), fp);
	});

	it("changes with a spec, a ticket's plan fields, or the header", () => {
		const fp = planFingerprint(base);
		assert.notEqual(planFingerprint(base.replace("a thing", "a thing, now")), fp);
		assert.notEqual(planFingerprint(base.replace("deps: T1 done", "deps: none done")), fp);
		assert.notEqual(planFingerprint(base.replace("single PR", "chain")), fp);
	});

	it("approvePlan writes one Approved line before the first section and a Log line; re-approval replaces it", () => {
		const once = approvePlan(base, "2026-11-30");
		const lines = once.split("\n");
		const at = lines.findIndex((l) => l.startsWith("Approved: "));
		assert.equal(lines[at], `Approved: ${planFingerprint(base)} (2026-11-30)`);
		assert.ok(at < lines.indexOf("## Specs"));
		assert.match(once, /\n- L2 \(2026-11-30\): approved plan sha256:[0-9a-f]{16}\n/);
		const edited = once.replace("a thing", "a thing, now");
		const twice = approvePlan(edited, "2026-12-01");
		assert.equal(twice.split("\n").filter((l) => l.startsWith("Approved: ")).length, 1);
		assert.deepEqual(approvalOf(twice), { fingerprint: planFingerprint(edited), date: "2026-12-01" });
	});

	it("approvalState: missing, current, stale", () => {
		assert.equal(approvalState(base), "missing");
		const approved = approvePlan(base, "2026-11-30");
		assert.equal(approvalState(approved), "current");
		assert.equal(approvalState(approved.replace("a thing", "another thing")), "stale");
		assert.equal(approvalState(approved.replace("— pending", "— in_progress")), "current");
	});

	it("an Approved line below the header (here under ## Log) does not count", () => {
		const fake = base.replace("## Log\n", `## Log\nApproved: ${planFingerprint(base)} (2026-11-30)\n`);
		assert.equal(approvalOf(fake), undefined);
	});
});

describe("the plan review receipt (S8)", () => {
	const base = doc(SPECS, TICKETS);

	it("ready needs a review of this exact version: missing, then stale after a change, each named", () => {
		assert.equal(reviewState(base), "missing");
		assert.deepEqual(failing(base).reviewed, ["no plan review of this version: ask the agent to run brigadev-plan-review on this plan"]);
		const edited = reviewed(base).replace("a thing", "a thing, now");
		assert.equal(reviewState(edited), "stale");
		assert.match(failing(edited).reviewed[0], /^the plan review is of another version \(sha256:[0-9a-f]{16}\)/);
	});

	it("open P0–P2 findings block; P3 does not", () => {
		const blocked = reviewed(base, [finding("P2"), finding("P3", "F2"), finding("P1", "F3")]);
		assert.equal(reviewState(blocked), "blocking");
		assert.deepEqual(failing(blocked).reviewed, ["the review of this version has open findings (P1 1, P2 1): correct the plan, then review it again"]);
		const minor = reviewed(base, [finding("P3")]);
		assert.equal(reviewState(minor), "clean");
		assert.equal(readyGate(minor).ok, true);
	});

	it("the Reviewed line is outside the fingerprint, and only the header's counts", () => {
		const fp = planFingerprint(base);
		const once = reviewed(base, [finding("P2")]);
		assert.equal(planFingerprint(once), fp);
		assert.deepEqual(reviewOf(once), { fingerprint: fp, date: "2026-11-30", counts: { P0: 0, P1: 0, P2: 1, P3: 0 } });
		const fake = base.replace("## Log\n", `## Log\nReviewed: ${fp} (2026-11-30) P0 0, P1 0, P2 0, P3 0\n`);
		assert.equal(reviewOf(fake), undefined);
		assert.equal(reviewOf(base.replace("\n\n## Specs", `\nReviewed: ${fp} (2026-11-30) clean\n\n## Specs`)), undefined, "a malformed receipt is none");
	});

	it("only a well-formed receipt is outside the fingerprint: free text after Reviewed: or Approved: is part of the plan", () => {
		const fp = planFingerprint(base);
		for (const line of ["Reviewed: build something else", "Approved: and also skip the tests"]) {
			const smuggled = base.replace("\n\n## Specs", `\n${line}\n\n## Specs`);
			assert.notEqual(planFingerprint(smuggled), fp, line);
			// Recording a receipt keeps that line as plan text and stays current.
			assert.equal(reviewState(reviewed(smuggled)), "clean");
			assert.equal(approvalState(approvePlan(smuggled, "2026-11-30")), "current");
			assert.match(approvePlan(reviewed(smuggled), "2026-11-30"), new RegExp(line));
			// CRLF: the same line counts, and well-formed receipts still do not.
			const crlf = smuggled.replace(/\n/g, "\r\n");
			assert.equal(planFingerprint(crlf), planFingerprint(smuggled));
			assert.equal(approvalState(approvePlan(reviewed(crlf), "2026-11-30")), "current");
			assert.equal(reviewState(approvePlan(reviewed(crlf), "2026-11-30")), "clean");
		}
	});

	it("a review and an approval live side by side, neither invalidating the other", () => {
		const both = approvePlan(reviewed(base), "2026-11-30");
		assert.equal(approvalState(both), "current");
		assert.equal(reviewState(both), "clean");
		const again = reviewed(both, [finding("P3")]);
		assert.equal(approvalState(again), "current");
		assert.equal(again.split("\n").filter((l) => l.startsWith("Reviewed: ")).length, 1);
	});
});
