// plan-first-workflow S4: a loop started on an approved plan pauses when the plan no longer matches its approval, and goes on after
// a new approval and `resume`. A plan that was never approved (tests that drive the Runner directly) runs as before.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { approvePlan } from "../../lib/plan-gate.ts";
import { parseTicketList } from "../../lib/ticket-list.ts";
import { resumeLoop } from "../src/control.ts";
import { commitFile, depsWithHook, docText, isolateEnv, makeWorker, makeWorkspace, openFixtureRunner, readDoc, type FixtureRunner, type Workspace } from "./fixture.ts";

let restoreEnv: () => void;
before(() => {
	restoreEnv = isolateEnv().restore;
});
after(() => restoreEnv());

let ws: Workspace;
let runner: FixtureRunner | undefined;
beforeEach(() => {
	ws = makeWorkspace();
});
afterEach(async () => {
	const reports = runner?.reports ?? [];
	await runner?.close();
	runner = undefined;
	ws.cleanup();
	assert.deepEqual(reports.map((report) => `${report.kind}: ${(report.error as Error)?.message}`), [], "the Harness reported no faults");
});

const T1 = "- T1 [S1] inline: first deps: none done: `test -f t1.txt` — pending";
const T2 = "- T2 [S2] inline: second deps: none done: `test -f t2.txt` — pending";
const PAUSED = /^plan changed since its approval \((stale|missing)\): approve it again with \/brigadev:ready, then resume$/;
const statuses = () => Object.fromEntries(parseTicketList(readDoc(ws)).tickets.map((t) => [t.id, t.status]));

/** While T1's done command runs (after the worker's conversation), the user changes the doc with `edit`. */
function editDuringT1(edit: (text: string) => string) {
	let done = false;
	return depsWithHook((command) => {
		if (command !== "test -f t1.txt" || done) return;
		done = true;
		writeFileSync(ws.docPath, edit(readDoc(ws)));
	});
}

describe("plan approval while running (S4)", () => {
	it("a spec edit pauses the loop at the next pick; a new approval and resume continue, with the edited spec's ticket reopened", async () => {
		writeFileSync(ws.docPath, approvePlan(docText([T1, T2]), "2026-11-30"));
		const worker = makeWorker({ T1: commitFile("t1.txt"), T2: commitFile("t2.txt") });
		runner = await openFixtureRunner(ws, worker, { deps: editDuringT1((text) => text.replace("First behavior.", "First behavior, reworded.")) });
		const id = await runner.start(ws.docPath);
		const paused = (await runner.settle(id)) as { status: string; paused: string };
		assert.equal(paused.status, "waiting");
		assert.match(paused.paused, PAUSED);
		assert.deepEqual(worker.prompts.map((p) => p.ticketId), ["T1"], "T2 did not start on a plan nobody approved");
		assert.equal((await runner.status(id)).kind, "plan");

		// Resume without a new approval: the next pick pauses again.
		assert.deepEqual((await resumeLoop(runner, ws.docPath)).result, "delivered");
		assert.match(((await runner.settle(id)) as { paused: string }).paused, PAUSED);
		assert.deepEqual(worker.prompts.map((p) => p.ticketId), ["T1"]);

		writeFileSync(ws.docPath, approvePlan(readDoc(ws), "2026-12-01"));
		assert.deepEqual((await resumeLoop(runner, ws.docPath)).result, "delivered");
		const outcome = (await runner.settle(id)) as { result: { status: string } };
		assert.equal(outcome.result.status, "done");
		assert.deepEqual(worker.prompts.map((p) => p.ticketId), ["T1", "T1", "T2"], "T1 ran again for its changed spec");
		assert.deepEqual(statuses(), { T1: "done", T2: "done" });
	});

	it("removing the approval pauses too", async () => {
		writeFileSync(ws.docPath, approvePlan(docText([T1, T2]), "2026-11-30"));
		const worker = makeWorker({ T1: commitFile("t1.txt"), T2: commitFile("t2.txt") });
		runner = await openFixtureRunner(ws, worker, { deps: editDuringT1((text) => text.replace(/^Approved: .*\n/m, "")) });
		const id = await runner.start(ws.docPath);
		assert.match(((await runner.settle(id)) as { paused: string }).paused, /\(missing\)/);
		assert.deepEqual(statuses(), { T1: "done", T2: "pending" });
	});

	it("the runner's own write-back never voids the approval", async () => {
		writeFileSync(ws.docPath, approvePlan(docText([T1, T2]), "2026-11-30"));
		const worker = makeWorker({ T1: commitFile("t1.txt"), T2: commitFile("t2.txt") });
		runner = await openFixtureRunner(ws, worker);
		const id = await runner.start(ws.docPath);
		assert.equal(((await runner.settle(id)) as { result: { status: string } }).result.status, "done");
		assert.deepEqual(statuses(), { T1: "done", T2: "done" });
	});
});
