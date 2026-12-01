import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { approvalOf, approvalState, approvePlan, planFingerprint, readyGate, runnableProblems } from "../lib/plan-gate.ts";

const HEADER = "# Feature\nObjective: x. Branch: `feat/x`. Delivery: single PR. Tests: `npm test`.";

function doc(specs: string[], tickets: string[], extra = ""): string {
	return [HEADER, extra, "", "## Specs", ...specs, "", "## Tasks", ...tickets, "", "## Log", '- L1 (2026-11-30): "build x"', ""].filter((line, i) => !(i === 1 && line === "")).join("\n");
}

const SPECS = ["- S1: a thing. Check: `npm test`.", "- S2: another. Check: `npm test -- b`."];
const TICKETS = ["- T1 [S1] inline: one deps: none done: `npm test` — pending", "- T2 [S2] inline: two deps: T1 done: `npm test -- b` — pending"];
const failing = (text: string) => Object.fromEntries(readyGate(text).checks.filter((c) => !c.ok).map((c) => [c.name, c.problems]));

describe("readyGate (S1)", () => {
	it("passes a plan whose specs resolve, have checks, and are covered", () => {
		const gate = readyGate(doc(SPECS, TICKETS));
		assert.equal(gate.ok, true, JSON.stringify(gate.checks));
		assert.deepEqual(
			gate.checks.map((c) => c.name),
			["runnable", "specs", "specs resolve", "specs checked", "specs covered"],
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
		const gate = readyGate(doc([...SPECS, "- S3: third. Check: `c`."], ["- T1 [S1–S2] inline: one deps: none done: `a` — pending", "- T2 [all] inline: two deps: none done: `b` — pending"]));
		assert.equal(gate.ok, true, JSON.stringify(gate.checks));
	});

	it("reads spec lines with a qualifier before the colon: `- S1 (assumption):`, `- S2 [D1]:`", () => {
		const gate = readyGate(doc(["- S1 (assumption): a thing. Check: `npm test`.", "- S2 [D1]: another. Check: `npm test -- b`."], TICKETS));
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
