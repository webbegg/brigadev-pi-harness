import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { acceptanceTickets, allowedCommands, approvalOf, approvalState, approvePlan, formatProblems, planFingerprint, readyGate, reviewOf, reviewState, runnableProblems } from "../lib/plan-gate.ts";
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

describe("formatProblems: the gate's checks a plan review needs first (plan-review-format-gate S1)", () => {
	const MALFORMED = doc(
		["- S1: a thing.", "  - Check: `npm test`.", "- S2: another. Check: `npm test -- b`."],
		["- T1 [S1] inline: one deps: none done: `npm test`", "- T2 [S2] inline: two deps: T1 done: it looks right — pending"],
	);

	it("names each format problem under its check, in the gate's order", () => {
		assert.deepEqual(formatProblems(MALFORMED), ["runnable: T1 has no status", "runnable: T2 done: is not a command", "specs checked: S1 has no Check:"]);
	});

	it("a well-formed plan has none, unreviewed or with an open decision; an unreadable decision line is one", () => {
		assert.deepEqual(formatProblems(doc(SPECS, TICKETS)), []);
		const decisions = (line: string) => doc(SPECS, TICKETS).replace("\n## Tasks", `\n## Decisions\n${line}\n\n## Tasks`);
		assert.deepEqual(formatProblems(decisions("- D1 (open): which one?")), []);
		assert.equal(failing(reviewed(decisions("- D1 (open): which one?"))).decisions.length, 1, "the gate still blocks it");
		const unreadable = formatProblems(decisions("- **D1**: bold"));
		assert.equal(unreadable.length, 1, unreadable.join("; "));
		assert.match(unreadable[0], /^decisions: ## Decisions line/);
	});

	it("on a reviewed plan, readyGate passes exactly when formatProblems is empty", () => {
		for (const text of [reviewed(doc(SPECS, TICKETS)), reviewed(MALFORMED)]) assert.equal(readyGate(text).ok, formatProblems(text).length === 0);
		assert.equal(readyGate(reviewed(MALFORMED)).ok, false);
	});
});

describe("readyGate (S1)", () => {
	it("passes a plan whose specs resolve, have checks, and are covered", () => {
		const gate = readyGate(reviewed(doc(SPECS, TICKETS)));
		assert.equal(gate.ok, true, JSON.stringify(gate.checks));
		assert.deepEqual(
			gate.checks.map((c) => c.name),
			["runnable", "specs", "specs resolve", "specs checked", "specs covered", "decisions", "acceptance", "reviewed"],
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
		const gate = readyGate(reviewed(withDecisions(doc(["- S1 (assumption): a thing. Check: `npm test`.", "- S2 [D1]: another. Check: `npm test -- b`."], TICKETS), ["- D1: use the existing parser."])));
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

/** The plan with a `## Decisions` section before `## Tasks`. */
function withDecisions(text: string, lines: string[]): string {
	return text.replace("\n## Tasks\n", `\n## Decisions\n${lines.join("\n")}\n\n## Tasks\n`);
}

describe("decisions and acceptance tickets (plan-first S10)", () => {
	it("an open question blocks ready; a [D#] a spec names must be a decision; an (allow) line names one command", () => {
		const text = withDecisions(doc(["- S1 [D1, D4]: a thing. Check: `npm test`.", SPECS[1]], TICKETS), [
			"- D1: keep the existing parser.",
			"- D2 (open): which store holds the token?",
			"- D3 (allow): no command here",
			"- D5 (allow): `npm install zod@3.23.8` the schema library S1 needs",
		]);
		assert.deepEqual(failing(text).decisions, ["D2 is open: decide it in the plan (a decided D# line), then review again", "D3 (allow) names no `command`", "S1 names D4, which is not under ## Decisions"]);
		const decided = text.replace("- D2 (open): which store holds the token?", "- D2: the OS keychain.").replace("- D3 (allow): no command here", "- D3: no command here").replace("[D1, D4]", "[D1]");
		assert.equal(failing(decided).decisions, undefined);
	});

	it("reads decisions above ## Log only: a section after it is outside the approved version and allows nothing (PR 5 R1-001)", () => {
		const text = `${doc(SPECS, TICKETS)}\n## Decisions\n- D1 (allow): \`rm -rf build\` added after approval\n- D2 (open): later?\n`;
		assert.deepEqual(allowedCommands(text), []);
		assert.equal(failing(text).decisions, undefined);
	});

	it("a decision line it cannot read, an unknown qualifier, or an (allow) with two commands blocks ready: an open question never passes as decided (PR 5 R1-003)", () => {
		const text = withDecisions(doc(SPECS, TICKETS), [
			"- D1 (open question): which store?",
			"- D2 (open) : spaced colon?",
			"* D3 (open): star bullet?",
			"- **D4 (open)**: bold?",
			"  - D5 (open): indented?",
			"- D6 (allow): `npm i` or `npm ci` either",
			"Some prose about D7 is fine.",
		]);
		assert.deepEqual(failing(text).decisions, [
			"D1 has an unknown qualifier (open question): use `- D1: ...`, `- D1 (open): ...`, or `- D1 (allow): ...`",
			"D6 (allow) names more than one `command`: one decision per command",
			"## Decisions line 2 is not `- D<n>: ...`, `- D<n> (open): ...`, or `- D<n> (allow): ...`: - D2 (open) : spaced colon?",
			"## Decisions line 3 is not `- D<n>: ...`, `- D<n> (open): ...`, or `- D<n> (allow): ...`: * D3 (open): star bullet?",
			"## Decisions line 4 is not `- D<n>: ...`, `- D<n> (open): ...`, or `- D<n> (allow): ...`: - **D4 (open)**: bold?",
			"## Decisions line 5 is not `- D<n>: ...`, `- D<n> (open): ...`, or `- D<n> (allow): ...`: - D5 (open): indented?",
		]);
	});

	it("a second ## Decisions heading above ## Log (in a code fence or not) blocks ready: the gate cannot tell which one is the plan's (PR 5 round 2)", () => {
		const fenced = withDecisions(doc(SPECS, TICKETS), ["- D1 (open): which store?"]).replace("## Specs", "```markdown\n## Decisions\n- D9: example\n```\n\n## Specs");
		assert.deepEqual(failing(fenced).decisions, ["## Decisions appears 2 times above ## Log: keep one section"]);
	});

	it("reads the allowed commands of a plan, exact and trimmed", () => {
		const text = withDecisions(doc(SPECS, TICKETS), ["- D1 (allow): `npm install zod@3.23.8` why", "- D2: `rm -rf x` is not allowed, only mentioned", "- D3 (allow):  `  npm run migrate  ` "]);
		assert.deepEqual(allowedCommands(text), ["npm install zod@3.23.8", "npm run migrate"]);
		assert.deepEqual(allowedCommands(doc(SPECS, TICKETS)), []);
	});

	it("an acceptance ticket commits failing tests (`! <cmd>`), and every ticket on its specs comes after it", () => {
		const ok = doc(SPECS, [
			"- T1 [S1] acceptance: tests for S1 deps: none done: `! node --test tests/a.test.ts` — pending",
			"- T2 [S1] inline: build S1 deps: T1 done: `node --test tests/a.test.ts` — pending",
			"- T3 [S1,S2] inline: wire S2 deps: T2 done: `npm test` — pending",
		]);
		assert.equal(failing(ok).acceptance, undefined, JSON.stringify(failing(ok)));
		const bad = doc(SPECS, [
			"- T1 [S1] acceptance: tests for S1 deps: none done: `node --test tests/a.test.ts` — pending",
			"- T2 [S1] inline: build S1 deps: none done: `node --test tests/a.test.ts` — pending",
			"- T3 [S2] inline: S2 deps: none done: `npm test` — pending",
			"- T4 [S1] inline: done before deps: none done: `x` — done abc1234",
		]);
		assert.deepEqual(failing(bad).acceptance, ["T1 is an acceptance ticket: its done: must be `! <test command>` (the tests are committed failing)", "T2 links S1 but does not depend on acceptance ticket T1"]);
		assert.deepEqual(acceptanceTickets(ok).map((t) => t.id), ["T1"]);
	});
});

describe("a document a grill wrote (terminal-grill S3)", () => {
	const grilled = (decisions: string[]) =>
		withDecisions(doc(["- S1 [D1]: a thing. Check: `npm test`.", "- S2 [D2]: another. Check: `npm test -- b`."], TICKETS), decisions).replace(
			"\n## Tasks\n",
			"\n## Terms\n- grill: the interview that settles a plan's decisions; avoid: round.\n\n## Tasks\n",
		);

	it("decisions citing their questions at the end of the line read as decided, and ## Terms between Decisions and Tasks breaks no check", () => {
		const gate = readyGate(reviewed(grilled(["- D1: keep the parser (q1)", "- D2: one PR (q2, q3, q4)"])));
		assert.equal(gate.ok, true, JSON.stringify(gate.checks));
	});

	it("a deferred question, `(open)` with its citation, blocks ready", () => {
		assert.deepEqual(failing(grilled(["- D1: keep the parser (q1)", "- D2 (open): which store holds the token? (q5)"])).decisions, ["D2 is open: decide it in the plan (a decided D# line), then review again"]);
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
