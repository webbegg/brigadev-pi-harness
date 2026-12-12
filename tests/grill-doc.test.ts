// The terminal grill (terminal-grill S2): `assets/grill.md` is the only definition of the grill, read by `/brigadev:grill` and by
// "Plan first". These tests pin the rules the plan settled, so a rewrite that drops one fails here.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ASSETS_ROOT, PACKAGE_ROOT } from "../lib/runtime.ts";

const grill = readFileSync(join(ASSETS_ROOT, "grill.md"), "utf8");
const has = (text: string, needles: string[], where: string) => {
	for (const needle of needles) assert.ok(text.includes(needle), `${where}: missing ${JSON.stringify(needle)}`);
};
/** The CHANGELOG section of the release that shipped the grill and auto-approve, from its heading to the next release's. */
const shippedIn = () => {
	const changelog = readFileSync(join(PACKAGE_ROOT, "CHANGELOG.md"), "utf8");
	const start = changelog.indexOf("## [0.32.0]");
	assert.ok(start !== -1, "no ## [0.32.0] in CHANGELOG.md");
	const end = changelog.indexOf("\n## [", start + 1);
	return changelog.slice(start, end === -1 ? undefined : end);
};
/** The text of one `## ` section of grill.md, by the start of its heading. */
const section = (heading: string) => {
	const start = grill.indexOf(`\n## ${heading}`);
	assert.ok(start !== -1, `no ## ${heading}`);
	const end = grill.indexOf("\n## ", start + 1);
	return grill.slice(start, end === -1 ? undefined : end);
};

describe("assets/grill.md (terminal-grill S2)", () => {
	it("has three phases in order, Grill, Spec, Tickets, then hands over to Ready and approval and /brigadev:ready", () => {
		const at = ["## 1. Grill", "## 2. Spec", "## 3. Tickets", "## Then"].map((h) => grill.indexOf(h));
		assert.ok(at.every((i) => i !== -1), `phase headings: ${at.join(", ")}`);
		assert.deepEqual([...at].sort((a, b) => a - b), at, "phases in order");
		has(section("Then"), ['"Ready and approval"', "`/brigadev:ready <doc>`", "plan review loop"], "Then");
	});

	it("each phase ends with its Log line, written by that phase (review R3-001)", () => {
		has(section("1. Grill"), ["log `Grill done (<n> questions)`"], "Grill");
		has(section("2. Spec"), ["log `Specs accepted (qN)`"], "Spec");
		has(section("3. Tickets"), ["log `Tasks accepted (qN)`", "its reproduce task first, `done: ! <cmd>`"], "Tickets");
	});

	it("the accept-or-change asks are questions like any other, and a change follows odd-tracking's update rule (review R2-001, R2-002)", () => {
		has(section("2. Spec"), ["its own `qN`, logged like a Grill answer", "Free text is a change", "a dismissal or no UI as in Grill step 5", "`odd-tracking.md`'s update rule", "rewrite only the affected `S#`", "reopen only its linked tasks"], "Spec");
	});

	it("the recommendation is ask_user_choice's 1-based `recommended`, and the hand-over keeps the \"go\" path (review R2-003)", () => {
		has(section("1. Grill"), ["its 1-based number as `recommended`"], "Grill");
		has(section("Then"), ['"go" builds it here'], "Then");
	});

	it("starts a feature document per odd-tracking with the topic as L1, and resumes one at its first unfinished phase", () => {
		const start = section("Start or resume");
		has(start, ["`odd-tracking.md`", "before the first question", "verbatim as L1", "unless a workflow already did", "then explore"], "start");
		has(start, ["name or path of an existing feature document", "keep its L1", "first phase whose end line is missing", 'all three present: go to "Then"', "after the highest `qN`", "targeted edits", "keeping task status"], "resume");
	});

	it("Grill: explores and probes first, never asks what the code or docs answer", () => {
		has(section("1. Grill"), ["Explore first", "a probe that fails on the current code", "its reproduction", "log the command and its output", "Never ask what the code or docs answer"], "explore");
	});

	it("Grill: one question per ask_user_choice, 2–6 options with their tradeoff, the recommended one marked, numbered qN", () => {
		has(section("1. Grill"), ["one question per `ask_user_choice` call", "never a batch", "2–6 options", "`description`", "`recommended`", "free text allowed", "`q1`, `q2`"], "questions");
	});

	it("Grill: each answer is written before the next question: a new decision or a refined one, cited at the end of the line, and a Log line", () => {
		has(section("1. Grill"), ["before the next question", "`- Dn: <decision> (qN)`", "add `qN` to its citation list", "`(q1, q2, q3)`", '`- Lk (<date>): qN "<question>" → "<picked label, or the free text verbatim>"`', "end of the line"], "answers");
	});

	it("Grill: a deferral is an (open) decision, a question back is answered and asked again, a dismissal is asked again, no UI means a numbered list", () => {
		has(section("1. Grill"), ["`- Dn (open): <question> (qN)`", "asked again with the same `qN`", "dismissed", "No interactive UI", "numbered list"], "free text");
	});

	it("Grill: settled words go to ## Terms; an (open) decision does not hold the phase open", () => {
		has(section("1. Grill"), ["`## Terms`", "avoid:", "no open fork would change a spec", "does not hold it open", "only at the ready gate", "how many questions"], "end of grill");
	});

	it("Spec: proposes specs (with docs scope and backward compatibility) and asks accept or change, two options", () => {
		has(section("2. Spec"), ["`## Specs`", "verbatim where they gave them", "`Check:`", "docs scope", "backward compatibility", "a proposal until the user accepts", "two options", '"Accept the specs" (recommended)', '"Change a spec"'], "spec");
	});

	it("Tickets: thin slices at the highest seam, accept or change, two options", () => {
		has(section("3. Tickets"), ["`## Tasks`", "`odd-tracking.md`", "thin end-to-end slices", "highest seam", "`deps:`", "`done:`", '"Accept the tasks" (recommended)', '"Change a task"'], "tickets");
	});
});

describe("the quick grill for Plan first (plan-auto-approve S5)", () => {
	it("sits after Tickets and before Then", () => {
		const at = ["## 3. Tickets", "## Quick grill", "## Then"].map((h) => grill.indexOf(h));
		assert.ok(at.every((i) => i !== -1), `headings: ${at.join(", ")}`);
		assert.deepEqual([...at].sort((a, b) => a - b), at, "in order");
	});

	it("keeps every rule of the phases but the accept asks: the probe, the reproduction, the reproduce task first", () => {
		has(section("Quick grill"), ["\"Plan first\"", "Grill step 1", "its reproduction", "reproduce task first", "`(open)` decisions", "dismissals", "no UI"], "Quick grill");
	});

	it("settles what it can, asks only the rest (zero questions is fine), writes specs and tasks without the accept asks", () => {
		has(section("Quick grill"), ["`- Dn: <decision> (settled: <reason>)`", "only the forks", "zero questions", "without the accept asks", "`Quick grill done (<n> questions)`", "`Specs written`", "`Tasks written`", '"Then"'], "Quick grill");
	});

	it("resume reads either set of end lines, and /brigadev:grill keeps the full grill", () => {
		has(section("Start or resume"), ["either set of end lines"], "resume");
		has(grill.slice(0, grill.indexOf("\n## ")), ["`Quick grill done (<n> questions)`", "`/brigadev:grill` runs the full grill"], "intro");
	});
});

describe("the grill costs no prompt text (terminal-grill S6)", () => {
	it("orchestrator.md does not mention the grill, and no skill does: the command and the workflows name grill.md", () => {
		assert.doesNotMatch(readFileSync(join(ASSETS_ROOT, "orchestrator.md"), "utf8"), /grill/i);
		for (const entry of readdirSync(join(PACKAGE_ROOT, "skills"), { withFileTypes: true }).filter((e) => e.isDirectory())) {
			assert.doesNotMatch(entry.name, /grill/i, entry.name);
			const head = readFileSync(join(PACKAGE_ROOT, "skills", entry.name, "SKILL.md"), "utf8").split(/\n---\n/)[0];
			assert.doesNotMatch(head, /grill/i, `${entry.name}: name or description`);
		}
	});
});

describe("the docs name the grill (terminal-grill S5)", () => {
	const read = (...parts: string[]) => readFileSync(join(...parts), "utf8");

	it("odd-tracking.md: the optional ## Terms section after Decisions, and decisions a grill settled cite (qN) at the end of the line", () => {
		const tracking = read(ASSETS_ROOT, "odd-tracking.md");
		const feature = tracking.slice(tracking.indexOf("## Feature document"), tracking.indexOf("## Ready and approval"));
		has(feature, ["`## Terms` (optional", "after `## Decisions`", "`(qN)` at the end of the line", "`grill.md`"], "odd-tracking.md");
	});

	it("README: the command row, the grill described and credited, and the Analysis sentence names Plan first", () => {
		const readme = read(PACKAGE_ROOT, "README.md");
		assert.match(readme, /^\| `\/brigadev:grill <topic>` \|/m);
		has(readme, ["mattpocock/skills", "grill-with-docs", "jasonku09/grill-with-ui", "with \"Plan first\", the grill's feature document stands in for it"], "README.md");
	});

	it("auto-approve and the quick grill are documented where they apply (plan-auto-approve S6)", () => {
		const tracking = read(ASSETS_ROOT, "odd-tracking.md");
		const ready = tracking.slice(tracking.indexOf("## Ready and approval"), tracking.indexOf("\n## ", tracking.indexOf("## Ready and approval") + 1));
		has(ready, ["approved automatically", "`/brigadev:autoapprove`", "Only code writes the header's `Approved:` line"], "odd-tracking.md Ready and approval");
		const readme = read(PACKAGE_ROOT, "README.md");
		assert.match(readme, /^\| `\/brigadev:autoapprove \[on\\\|off\\\|always\\\|never\\\|status\]` \|/m);
		assert.match(readme, /^\| `plans\.autoApprove` \|/m);
		has(readme, ["quick grill", "writes a protected path by name", "not a sandbox"], "README.md");
		has(read(PACKAGE_ROOT, "docs", "configuration.md"), ['"plans": { "autoApprove": false }', "- `plans.autoApprove`"], "docs/configuration.md");
		const release = shippedIn();
		const added = release.slice(release.indexOf("### Added"), release.indexOf("\n### ", release.indexOf("### Added") + 1));
		has(added, ["`/brigadev:autoapprove [on|off|always|never|status]`", "quick grill"], "CHANGELOG Added");
		has(release, ["writes a protected path"], "CHANGELOG");
	});

	it("CHANGELOG: an Added entry in the release that shipped the grill (0.32.0)", () => {
		const release = shippedIn();
		assert.ok(release.includes("### Added"), "no ### Added under [0.32.0]");
		// Only the Added section: the slice ends at the next ### heading, so an entry under ### Removed does not count.
		const start = release.indexOf("### Added");
		const end = release.indexOf("\n### ", start + 1);
		const added = release.slice(start, end === -1 ? undefined : end);
		assert.match(added, /`\/brigadev:grill <topic>`/);
	});
});
