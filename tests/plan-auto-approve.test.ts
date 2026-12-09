// S1: what happens after a clean plan review, from the session's choice, the saved default, and the plan's (allow) decisions.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { autoApproveDecision, PLAN_AUTO_ENTRY, savedAutoApprove, sessionAutoApprove } from "../lib/plan-auto-approve.ts";

const PLAN = "# P\nObjective: x\n\n## Specs\n- S1 [D1]: x. Check: `npm test`\n\n## Decisions\n- D1: y\n\n## Tasks\n- T1 [S1] inline: x deps: none done: `npm test` — pending\n\n## Log\n";
const ALLOW_PLAN = PLAN.replace("- D1: y\n", "- D1: y\n- D2 (allow): `npm publish` the release\n");

describe("autoApproveDecision (S1)", () => {
	const rows: Array<[string, "on" | "off" | undefined, boolean | undefined, string]> = [
		["session on", "on", undefined, "approve"],
		["session on over a saved false", "on", false, "approve"],
		["session off", "off", undefined, "manual"],
		["session off over a saved true", "off", true, "manual"],
		["no session choice, saved true", undefined, true, "approve"],
		["no session choice, saved false: no offer", undefined, false, "manual"],
		["no session choice, nothing saved", undefined, undefined, "offer"],
	];
	for (const [name, session, saved, expected] of rows) {
		it(`${name} → ${expected}`, () => assert.equal(autoApproveDecision({ session, saved, text: PLAN }), expected));
	}

	it("a plan with an (allow) decision is manual whatever the setting", () => {
		assert.equal(autoApproveDecision({ session: "on", saved: true, text: ALLOW_PLAN }), "manual");
		assert.equal(autoApproveDecision({ session: undefined, saved: undefined, text: ALLOW_PLAN }), "manual");
	});
});

describe("sessionAutoApprove (S1)", () => {
	const entry = (data: unknown) => ({ type: "custom", customType: PLAN_AUTO_ENTRY, data });

	it("is undefined without an entry", () => {
		assert.equal(sessionAutoApprove([]), undefined);
		assert.equal(sessionAutoApprove([{ type: "custom", customType: "other", data: { on: true } }]), undefined);
	});

	it("the latest entry wins", () => {
		assert.equal(sessionAutoApprove([entry({ on: true }), entry({ on: false })]), "off");
		assert.equal(sessionAutoApprove([entry({ on: false }), { type: "message" }, entry({ on: true })]), "on");
	});

	it("ignores an entry without a boolean", () => {
		assert.equal(sessionAutoApprove([entry({ on: true }), entry({ on: "yes" }), entry(undefined)]), "on");
	});
});

describe("savedAutoApprove (S1)", () => {
	it("reads plans.autoApprove as true, false, or absent", () => {
		assert.equal(savedAutoApprove({ plans: { autoApprove: true } }), true);
		assert.equal(savedAutoApprove({ plans: { autoApprove: false } }), false);
		assert.equal(savedAutoApprove({}), undefined);
	});

	it("reads a non-boolean value as absent", () => {
		assert.equal(savedAutoApprove({ plans: { autoApprove: "yes" } } as never), undefined);
		assert.equal(savedAutoApprove({ plans: "on" } as never), undefined);
	});
});
