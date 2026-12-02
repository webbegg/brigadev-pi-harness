import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { planFingerprint } from "../lib/plan-gate.ts";
import { recordPlanReview } from "../lib/plan-review.ts";
import { cleanText, planSummary } from "../lib/plan-summary.ts";

const PLAN = [
	"# Login page",
	"Objective: users sign in with email. Branch: `feat/login`. Tests: `npm test`.",
	"",
	"## Specs",
	"- S1 [D1]: The form signs a user in with email and password. Check: `npm test`",
	"- S2: Sessions last 7 days. Check: `npm test`",
	"",
	"## Decisions",
	"- D1: Email only, no username.",
	"",
	"## Tasks",
	"- T1 [S1,S2] acceptance: login tests deps: none done: `! npm test` — pending",
	"- T2 [S1,S2] inline: login form deps: T1 done: `npm test` — pending",
	"",
	"## Log",
	'- L1 (2026-12-01): "add login"',
	"",
].join("\n");

const reviewed = (text: string) =>
	recordPlanReview(text, "2026-12-01", planFingerprint(text), [{ id: "F1", severity: "P3", location: "T2", problem: "T2 is large.", impact: "x", correction: "Split it." }]);

describe("planSummary: what /brigadev:ready shows before its confirm (grill-planning S3)", () => {
	it("is one line: title, path, fingerprint, spec and ticket counts, and the review counts", () => {
		const text = reviewed(PLAN);
		const lines = planSummary(text, "~/x/tasks/login.md").split("\n");
		assert.equal(lines.length, 1);
		assert.equal(lines[0], `Plan: Login page · ~/x/tasks/login.md · ${planFingerprint(text)} · 2 specs, 2 tickets · review P0 0, P1 0, P2 0, P3 1`);
	});

	it("says when there is no review", () => {
		assert.match(planSummary(PLAN, "p"), / · no review$/);
	});

	it("adds each (allow) decision whole: the runner runs those commands without asking", () => {
		const text = PLAN.replace("- D1: Email only, no username.", "- D1: Email only, no username.\n- D2 (allow): `npm run db:reset -- --force. && echo ok` resets the test db. It is local.");
		const lines = planSummary(text, "p").split("\n");
		assert.equal(lines.length, 3);
		assert.equal(lines[1], "Allows (the runner runs these without asking):");
		assert.equal(lines[2], "  D2: `npm run db:reset -- --force. && echo ok` resets the test db. It is local.");
	});

	it("shows terminal controls in the title, the path, and an (allow) command as visible markers; nothing is deleted", () => {
		const text = PLAN.replace("# Login page", "# Login \u001b]0;x\u0007page").replace(
			"- D1: Email only, no username.",
			"- D1: Email only, no username.\n- D2 (allow): `ok\u001b]  rm -rf build` cleans the build.",
		);
		const out = planSummary(text, "~/t\u001b[2J.md");
		assert.doesNotMatch(out, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
		assert.match(out, /Plan: Login \\x1b\]0;x\\x07page · ~\/t\\x1b\[2J\.md/);
		assert.match(out, /D2: `ok\\x1b\]  rm -rf build` cleans the build\./);
	});
});

describe("cleanText", () => {
	it("turns controls, bidi, zero-width, separators, and lone surrogates into markers; keeps tab, newline, emoji, and accents", () => {
		assert.equal(cleanText("a\u200bb\u2028c\ufeffd\ud800e"), "a\\u{200b}b\\u{2028}c\\u{feff}d\\u{d800}e");
		assert.equal(cleanText("a\u001b]0;x\nb\u2067c"), "a\\x1b]0;x\nb\\u{2067}c");
		assert.equal(cleanText("npm \u202etset"), "npm \\u{202e}tset");
		assert.equal(cleanText("café 🚀\tok"), "café 🚀\tok");
	});
});
