// S1: what happens after a clean plan review, from the session's choice, the saved default, and the plan's (allow) decisions.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterCleanReview, autoApproveDecision, PLAN_AUTO_ENTRY, savedAutoApprove, sessionAutoApprove, type AfterReviewIo } from "../lib/plan-auto-approve.ts";
import { approvalState, planFingerprint } from "../lib/plan-gate.ts";
import { withReview } from "./helpers/plan.ts";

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

describe("afterCleanReview: the failure paths (S2, S3; review R3-001)", () => {
	const READY = withReview(PLAN);
	const setup = () => {
		const dir = mkdtempSync(join(tmpdir(), "auto-approve-"));
		const path = join(dir, "plan.md");
		writeFileSync(path, READY);
		return { dir, path, fingerprint: planFingerprint(READY) };
	};
	const io = (over: Partial<AfterReviewIo> = {}) => {
		const calls = { selects: 0, appended: [] as boolean[], saved: [] as boolean[] };
		const value: AfterReviewIo = {
			entries: () => [],
			saved: () => undefined,
			select: async () => (calls.selects++, "This session"),
			append: (on) => void calls.appended.push(on),
			saveDefault: (on) => void calls.saved.push(on),
			date: () => "2026-12-09",
			...over,
		};
		return { value, calls };
	};

	it("the fixture passes the ready gate and is approved on This session", async () => {
		const { dir, path, fingerprint } = setup();
		try {
			const { value, calls } = io();
			assert.match(await afterCleanReview(path, "plan.md", fingerprint, value), /approved automatically/);
			assert.equal(calls.selects, 1);
			assert.equal(approvalState(readFileSync(path, "utf8")), "current");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("a plan changed before the offer is neither offered nor approved", async () => {
		const { dir, path, fingerprint } = setup();
		try {
			writeFileSync(path, READY.replace("Objective: x", "Objective: y"));
			const { value, calls } = io();
			assert.match(await afterCleanReview(path, "plan.md", fingerprint, value), /ready for their approval with \/brigadev:ready/);
			assert.equal(calls.selects, 0);
			assert.equal(approvalState(readFileSync(path, "utf8")), "missing");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("a select that throws is no answer: nothing appended or approved", async () => {
		const { dir, path, fingerprint } = setup();
		try {
			const { value, calls } = io({ select: async () => { throw new Error("dialog closed"); } });
			assert.match(await afterCleanReview(path, "plan.md", fingerprint, value), /ready for their approval with \/brigadev:ready/);
			assert.deepEqual(calls.appended, []);
			assert.equal(approvalState(readFileSync(path, "utf8")), "missing");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("Always whose save fails approves nothing and appends nothing (the caller reports the error)", async () => {
		const { dir, path, fingerprint } = setup();
		try {
			const { value, calls } = io({ select: async () => "Always", saveDefault: () => { throw new Error("EACCES"); } });
			await assert.rejects(afterCleanReview(path, "plan.md", fingerprint, value), /EACCES/);
			assert.deepEqual(calls.appended, []);
			assert.equal(approvalState(readFileSync(path, "utf8")), "missing");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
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
