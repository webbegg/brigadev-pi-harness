// S12: the outcome category of what the runner records. One pure mapping (`outcomeOf`), and the ` [outcome: <word>]` tag on the Log lines, the
// needs-you ticket notes, and the `status` lines that say why the loop waits.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { parseTicketList } from "../../lib/ticket-list.ts";
import { statusText } from "../src/control.ts";
import { OUTCOME_EVENTS, outcomeOf, outcomeTag, pauseOutcome, type OutcomeEvent } from "../src/outcome.ts";
import { askUser, commitFile, docText, isolateEnv, makeWorker, makeWorkspace, openFixtureRunner, readDoc, ticketLine, type FixtureRunner, type Workspace } from "./fixture.ts";

describe("outcomeOf (S12): the user's mapping", () => {
	const expected: Record<OutcomeEvent, string> = {
		"ticket-done": "success",
		merged: "success",
		"ticket-failed": "flawed",
		"failures-pause": "flawed",
		"fix-budget-used": "flawed",
		"no-verdict": "flawed",
		"cost-cap": "blocked",
		"push-refused": "blocked",
		"ci-expired": "blocked",
		"missing-command": "blocked",
		integrity: "blocked",
		"sync-conflict": "blocked",
		environment: "blocked",
		decision: "manual",
		"decision-expired": "manual",
		"merge-waiting": "manual",
		"merge-expired": "manual",
		"user-pause": "manual",
		"doc-edited": "manual",
		"pr-closed": "manual",
	};

	it("maps every event to its category", () => {
		assert.deepEqual([...OUTCOME_EVENTS].sort(), Object.keys(expected).sort(), "the table covers every event");
		for (const [event, outcome] of Object.entries(expected)) assert.equal(outcomeOf(event as OutcomeEvent), outcome, event);
	});

	it("tags a line, and maps the loop's pause kinds", () => {
		assert.equal(outcomeTag("ticket-done"), " [outcome: success]");
		assert.deepEqual(
			(["user", "conflict", "failures", "integrity", "cost"] as const).map((kind) => pauseOutcome(kind)),
			["manual", "manual", "flawed", "blocked", "blocked"],
		);
	});
});

describe("outcome tags on what the runner writes", () => {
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
		await runner?.close();
		runner = undefined;
		ws.cleanup();
	});

	const logLines = () => readDoc(ws).split("## Log\n")[1].trim().split("\n");

	it("a done ticket is success, a ticket blocked after its attempts is flawed, two in a row pause as flawed (status says so)", async () => {
		const fails = (id: string) => `- ${id} [S1] inline: fails deps: none done: \`cat never.txt\` — pending`;
		writeFileSync(ws.docPath, docText(["- T1 [S1] inline: first deps: none done: `test -f t1.txt` — pending", fails("T2"), fails("T3")]));
		const worker = makeWorker({ T1: commitFile("t1.txt"), T2: commitFile("t2.txt"), T3: commitFile("t3.txt") });
		runner = await openFixtureRunner(ws, worker);
		const id = await runner.start(ws.docPath, { maxAttempts: 1 });
		assert.equal((await runner.settle(id)).status, "waiting");

		const logs = logLines();
		assert.match(logs.find((line) => /T1 done/.test(line))!, /\(test -f t1\.txt passed\) \[outcome: success\]$/);
		assert.match(logs.find((line) => /T2 blocked/.test(line))!, /needs you: done check failed after 1 attempt.* \[outcome: flawed\]$/);
		const t2 = parseTicketList(readDoc(ws)).tickets.find((ticket) => ticket.id === "T2")!;
		assert.match(t2.note, /^needs you: done check failed after 1 attempt \[outcome: flawed\]$/);
		// A done ticket's note is its evidence, not a needs-you reason: untagged.
		assert.match(ticketLine(readDoc(ws), "T1"), /— done [0-9a-f]{7} \(test -f t1\.txt passed\)$/);

		const status = await statusText(runner, ws.docPath);
		assert.match(status.text, /^loop: paused: two consecutive tickets failed: T2, T3 \[outcome: flawed\]$/m);
	});

	it("a decision is manual: the ticket note, its Log line, and the decision in status", async () => {
		writeFileSync(ws.docPath, docText(["- T1 [S1] inline: storage deps: none done: `test -f t1.txt` — pending"]));
		const worker = makeWorker({ T1: [askUser("Which storage?", ["SQLite", "JSONL"], { recommended: 1 })] });
		runner = await openFixtureRunner(ws, worker);
		const id = await runner.start(ws.docPath);
		assert.equal((await runner.settle(id)).status, "waiting");

		assert.match(ticketLine(readDoc(ws), "T1"), /— blocked needs you: decision: Which storage\? \(answer: .*\) \[outcome: manual\]$/);
		assert.match(logLines().find((line) => /T1 blocked/.test(line))!, /needs you: decision: Which storage\? \[outcome: manual\]$/);
		assert.match((await statusText(runner, ws.docPath)).text, /^decision T1: Which storage\? \[outcome: manual\]$/m);
	});
});
