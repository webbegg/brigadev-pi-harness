// The web page's plan view (plan-first-workflow S7): which lines get a comment button, what Approve sends, and that the runner's board hides it.
// The page is one static file, so its pieces are read from the asset (as web-prompt-column.test.ts does); the server side is tested in
// web-ui-extension.test.ts and plan-docs.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ASSETS_ROOT } from "../lib/runtime.ts";

const page = readFileSync(join(ASSETS_ROOT, "web-ui", "index.html"), "utf8");
const source = (pattern: RegExp): string => {
	const match = pattern.exec(page);
	assert.ok(match, `the page has ${pattern}`);
	return match[0];
};

const ANCHOR = new Function(`${source(/var ANCHOR = .*;/)}\nreturn ANCHOR;`)() as RegExp;

test("plan view: specs, tickets, and FIX tickets are anchors; prose, Log lines, and look-alikes are not", () => {
	const ids = (line: string) => ANCHOR.exec(line)?.[1];
	assert.equal(ids("- S1: a thing. Check: `x`."), "S1");
	assert.equal(ids("- S2 (assumption): a thing."), "S2");
	assert.equal(ids("- S3a [D1]: a thing."), "S3a");
	assert.equal(ids("- T4 [S1] inline: one deps: none done: `x` — pending"), "T4");
	assert.equal(ids("- FIX-2 [S1] inline: fix deps: none done: `x` — pending"), "FIX-2");
	for (const line of ["- L1 (2026-11-30): x", "- Sx: no", "- S1xy: no", "S1: no dash", "  - S1: nested", "- Tasks are listed below"]) assert.equal(ids(line), undefined, line);
});

test("plan view: a spec's qualifiers stay and its colon goes; a ticket's text is kept as it is", () => {
	const strip = new Function(`${source(/function anchorText\(rest\) \{.*\}/)}\nreturn anchorText;`)() as (rest: string) => string;
	assert.equal(strip(": a thing.").trim(), "a thing.");
	assert.equal(strip(" (assumption): a thing.").trim(), "(assumption) a thing.");
	assert.equal(strip(" (a) [D1]: a thing.").trim(), "(a) [D1] a thing.");
	assert.equal(strip(" [S1,S2] inline: counter deps: none").trim(), "[S1,S2] inline: counter deps: none");
});

test("plan view: Approve sends the plan's file name and the fingerprint the page shows, after a confirm; nothing else approves", () => {
	assert.match(page, /window\.confirm\("Approve " \+ p\.id \+ " as " \+ p\.fingerprint/);
	assert.match(page, /\{ action: "approve-plan", doc: p\.id, fingerprint: p\.fingerprint \}/);
	assert.equal(page.match(/approve-plan/g)?.length, 1, "one place sends it");
	// Approve is offered only when the gate passes and the plan is not approved as it is.
	assert.match(page, /disabled: !ok \|\| busy/);
	assert.match(page, /current \? null : h\("button", \{ class: "btn good"/);
});

test("plan view: the runner's board hides it (the runner approves nothing) and comments go through the composer", () => {
	assert.match(page, /\$\("open-plans"\)\.hidden = runner \|\| !state\.plans\.size;/);
	assert.match(page, /prefix = "\[plan " \+ \(p\.display \|\| p\.path\)/);
	assert.match(page, /case "plan":\n\t\t\t\tif \(typeof d\.id !== "string"\) break;\n\t\t\t\tif \(d\.removed\) state\.plans\.delete\(d\.id\);/);
});

test("plan view: review findings sit at the anchors their location names (the first one when several), the rest at the top (S8)", () => {
	const findingsAt = new Function(`${source(/function findingsAt\(p, id\) \{.*\}/)}\nreturn findingsAt;`)() as (p: object, id: string) => Array<{ id: string }>;
	const p = { findings: [{ id: "F1", location: "S1" }, { id: "F2", location: "S1,T2" }, { id: "F3", location: "header" }] };
	assert.deepEqual(findingsAt(p, "S1").map((f) => f.id), ["F1", "F2"]);
	assert.deepEqual(findingsAt(p, "T2").map((f) => f.id), ["F2"]);
	assert.deepEqual(findingsAt(p, "S10").map((f) => f.id), [], "S1 is not S10");
	assert.match(page, /if \(placed\[f\.id\]\) return false;/);
	assert.match(page, /placed = Object\.create\(null\);/, "an id like `constructor` is not already placed (R1-003)");
	assert.match(page, /The review receipt counts " \+ counted \+ " findings, but ## Log shows/);
	assert.match(page, /"Review findings on the plan as a whole"/);
});

test("plan view: Review asks the agent for a brigadev-plan-review run; the page never writes a review (S8)", () => {
	// The absolute path: the launch takes ~/ too, but the agent gets the exact file (B1).
	assert.match(page, /text: "Run the plan review loop on " \+ p\.path \+ ": subagent brigadev-plan-review with that featureDoc, correct every P0–P2 finding without asking me, and review again until it is clean/);
	assert.doesNotMatch(page, /Then tell me what it found/, "one-gesture S1: the loop runs without the user");
	assert.doesNotMatch(page, /action: "review-plan"|Reviewed: sha256/, "no page action records a review");
	assert.match(page, /current \|\| reviewed \|\| p\.tooLarge \? null : h\("button", \{ class: "btn", onclick: function \(\) \{ reviewPlan\(p\); \}/);
});

test("Plans panel: active plans by default, the rest under Finished behind Show all; the count names active plans (one-gesture S5)", () => {
	assert.match(page, /var active = plans\.filter\(function \(p\) \{ return p\.active !== false; \}\)/);
	assert.match(page, /"Show all \(" \+ plans\.length \+ "\)"/);
	assert.match(page, /h\("div", \{ class: "sub", text: "Finished" \}\)/);
	assert.match(page, /state\.plans\.forEach\(function \(p\) \{ if \(p\.active !== false\) activeCount\+\+; \}\);/);
});

test("plan view: a plan that passes the gate and is not approved shows the approval card's text above the plan (one-gesture S5)", () => {
	assert.match(page, /ok && !current && p\.card \? h\("pre", \{ class: "plan-card", text: p\.card \}\) : null/);
});

test("the page's script parses", () => {
	const scripts = [...page.matchAll(/<script>\n([\s\S]*?)<\/script>/g)].map((m) => m[1]);
	assert.ok(scripts.length >= 1);
	for (const script of scripts) assert.doesNotThrow(() => new Function(script));
});

test("the status strip never shows 'null': drawNow passes replaceChildren only nodes (it stringifies a null)", () => {
	const fn = source(/function drawNow\(\) \{[\s\S]*?\n\t\}\n/);
	const run = (state: object) => {
		let args: unknown[] = [];
		const now = { _sig: null, replaceChildren: (...children: unknown[]) => void (args = children) };
		new Function("state", "$", "h", "isRunner", `${fn}\ndrawNow();`)(state, () => now, (tag: string) => ({ tag }), () => false);
		return args;
	};
	for (const state of [{ phase: null, live: { active: false, text: "" }, running: false }, { phase: { phase: "explore", detail: "x" }, live: { active: true, text: "hi" }, running: true }]) {
		const args = run(state);
		assert.ok(args.length > 0);
		assert.ok(args.every((a) => a !== null && a !== undefined), JSON.stringify(args));
	}
});
