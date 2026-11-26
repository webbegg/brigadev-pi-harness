// S15: the queue. Every loop in the runner's store (each doc started with `start`): its doc, its phase as `status` prints it, its spend of the cap, how many things
// wait on a person, its PR url, and the backport PRs (S16) of its merged PR. Read-only, in `status` with no doc, and on the board as a `brigadev_queue` snapshot event
// behind the board's sign-in, every string through the board's redaction.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { repoDocsDir } from "../../lib/repo-docs.ts";
import { backportsDir, type BackportRecord } from "../src/backport.ts";
import { serveBoard, type ServedBoard } from "../src/board.ts";
import { main, storePathFor } from "../src/cli.ts";
import { queueOf, readQueue } from "../src/queue.ts";
import type { LoopStatus } from "../src/runner.ts";
import { askUser, docText, isolateEnv, makeWorker, makeWorkspace, openFixtureRunner, type FixtureRunner, type Isolation, type Workspace } from "./fixture.ts";

let isolation: Isolation;
let env: Record<string, string | undefined>;
before(() => {
	isolation = isolateEnv();
	env = { BRIGADEV_HOME: process.env.BRIGADEV_HOME };
});
after(() => isolation.restore());

let ws: Workspace;
let runner: FixtureRunner | undefined;
let served: ServedBoard | undefined;
let doc2: string;
beforeEach(() => {
	rmSync(isolation.brigadevHome, { recursive: true, force: true });
	ws = makeWorkspace();
	doc2 = join(ws.root, "feature-2.md");
	writeFileSync(ws.docPath, docText([ASKS]));
	writeFileSync(doc2, docText([SHIPPED]));
});
afterEach(async () => {
	await served?.close();
	served = undefined;
	const reports = runner?.reports ?? [];
	await runner?.close();
	runner = undefined;
	ws.cleanup();
	assert.deepEqual(reports.map((report) => `${report.kind}: ${(report.error as Error)?.message}`), [], "the Harness reported no faults");
});

const ASKS = "- T1 [S1] inline: first deps: none done: `test -f t1.txt` — pending";
const SHIPPED = "- T1 [S1] inline: shipped deps: none done: `true` — done abc1234 (true passed)";
const TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

async function openStore() {
	const path = storePathFor(ws.repo, env);
	mkdirSync(dirname(path), { recursive: true });
	return openNodeSqliteStorage(path);
}

/** Two loops in one store: the first parked on a decision (one thing needs you), the second done. */
async function twoLoops(storage?: Awaited<ReturnType<typeof openStore>>) {
	runner = await openFixtureRunner(ws, makeWorker({ T1: [askUser("Which storage?", ["SQLite", "JSONL"])] }), storage ? { storage } : {});
	const first = await runner.start(ws.docPath);
	assert.equal((await runner.settle(first)).status, "waiting");
	const second = await runner.start(doc2);
	assert.equal((await runner.wait(second)).status, "completed");
	return runner;
}

function record(partial: Partial<BackportRecord> & Pick<BackportRecord, "number" | "target" | "status">): BackportRecord {
	return { branch: `backport/${partial.number}-to-${partial.target}`, worktree: "/tmp/wt", commit: "c0ffee1", at: 0, ...partial };
}

function writeRecord(value: BackportRecord) {
	const dir = backportsDir(repoDocsDir(ws.repo));
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${value.number}-to-${value.target}.json`), JSON.stringify(value));
}

/** The first event of `type` on the board's stream, read as the page reads it (the secret in a header). */
async function firstEvent(base: string, secret: string, type: string): Promise<any> {
	const controller = new AbortController();
	const res = await fetch(`${base}events`, { headers: { authorization: `Bearer ${secret}` }, signal: controller.signal });
	assert.equal(res.status, 200);
	const reader = res.body!.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) throw new Error(`the stream ended before a ${type} event`);
			buffer += decoder.decode(chunk.value, { stream: true });
			let at: number;
			while ((at = buffer.indexOf("\n\n")) >= 0) {
				const frame = buffer.slice(0, at);
				buffer = buffer.slice(at + 2);
				const data = frame.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
				if (!data) continue;
				const event = JSON.parse(data) as { type: string; data: unknown };
				if (event.type === type) return event.data;
			}
		}
	} finally {
		controller.abort();
	}
}

describe("the queue (S15)", () => {
	it("lists every loop of the store: doc, phase, spend of cap, needs-you count", async () => {
		const r = await twoLoops();
		const queue = await readQueue(r, repoDocsDir(ws.repo));
		assert.deepEqual(
			queue.loops.map((loop) => [loop.docPath, loop.phase, loop.needsYou, loop.spent, loop.cap]),
			[
				[ws.docPath, "sleeping (waiting for 1 decision)", 1, 0, 5],
				[doc2, "done", 0, 0, 5],
			],
		);
		assert.deepEqual(queue.backports, []);
	});

	it("shows the PR loop's phase and url, and puts each backport under the loop whose PR it backports", () => {
		const base = { decisions: [], lastKeys: {}, epoch: 0, cost: { spent: 1.5, cap: 5 } };
		const statuses = [
			{ ...base, taskId: "1", docPath: "/a.md", state: "sleeping", pr: { taskId: "9", phase: "wait-merge", asleep: true, url: "https://github.com/acme/repo/pull/4", number: 4, decisions: [], lastKeys: {}, mergeKey: "merge-1" } },
			{ ...base, taskId: "2", docPath: "/b.md", state: "done", merged: { url: "https://github.com/acme/repo/pull/1", number: 1 } },
			{ ...base, taskId: "3", docPath: "/c.md", state: "paused", reason: "paused by user", resumeKey: "resume-0" },
		] as unknown as LoopStatus[];
		const opened = record({ number: 1, target: "release-1", status: "opened", url: "https://github.com/acme/repo/pull/2" });
		const other = record({ number: 7, target: "release-1", status: "needs-you", reason: "the suite failed on release-1" });
		const queue = queueOf(statuses, [opened, other]);
		assert.deepEqual(
			queue.loops.map((loop) => [loop.docPath, loop.phase, loop.needsYou, loop.pr?.url, loop.backports.map((bp) => bp.target)]),
			[
				["/a.md", "pr: wait-merge", 1, "https://github.com/acme/repo/pull/4", []],
				["/b.md", "done (merged https://github.com/acme/repo/pull/1)", 0, "https://github.com/acme/repo/pull/1", ["release-1"]],
				["/c.md", "paused: paused by user", 1, undefined, []],
			],
		);
		assert.deepEqual(queue.backports, [other], "a backport of a PR no loop opened is listed on its own");
	});

	it("`status` with no doc lists every loop, and the backports", async () => {
		await twoLoops(await openStore());
		await runner!.close();
		runner = undefined;
		writeRecord(record({ number: 7, target: "release-1", status: "needs-you", reason: "the suite failed on release-1" }));
		let stdout = "";
		let stderr = "";
		const code = await main(["status"], env, { out: (text) => (stdout += `${text}\n`), err: (text) => (stderr += `${text}\n`) }, ws.repo);
		assert.equal(code, 0, stderr);
		assert.match(stdout, /queue: 2 loops/);
		assert.ok(stdout.includes(`${ws.docPath}  sleeping (waiting for 1 decision)  spend $0.00 of $5.00  needs you: 1`), stdout);
		assert.ok(stdout.includes(`${doc2}  done  spend $0.00 of $5.00  needs you: 0`), stdout);
		assert.match(stdout, /backport #7 → release-1: needs-you: the suite failed on release-1/);
	});

	it("`status` with no doc and no store says so (exit 0)", async () => {
		let stdout = "";
		const code = await main(["status"], env, { out: (text) => (stdout += `${text}\n`), err: () => {} }, ws.repo);
		assert.equal(code, 0);
		assert.match(stdout, /queue: no loops/);
	});

	it("the board publishes the queue as a snapshot event, only behind its sign-in, redacted", async () => {
		const r = await twoLoops();
		writeRecord(record({ number: 7, target: "release-1", status: "needs-you", reason: `gh said ${TOKEN}`, url: `https://user:${TOKEN}@github.com/acme/repo/pull/8` }));
		served = await serveBoard(r, ws.docPath, { debounceMs: 10, pollMs: 2_000 });
		await served.board.refresh();
		const base = served.server.url;
		assert.equal((await fetch(`${base}events`)).status, 401, "no secret, no stream");
		const code = new URL(served.server.openUrl()).searchParams.get("code")!;
		const session = await fetch(`${base}session`, { method: "POST", headers: { "x-brigadev-code": code } });
		const { secret } = (await session.json()) as { secret: string };
		const queue = await firstEvent(base, secret, "brigadev_queue");
		assert.equal(queue.scope, "queue");
		assert.deepEqual(
			queue.loops.map((loop: any) => [loop.docPath, loop.phase, loop.needsYou, loop.spent, loop.cap]),
			[
				[basename(ws.docPath), "sleeping (waiting for 1 decision)", 1, 0, 5],
				[basename(doc2), "done", 0, 0, 5],
			],
			"review R1-003: the page gets the doc's name, as it does for its own doc, not an absolute path",
		);
		assert.equal(queue.backports.length, 1);
		assert.deepEqual(Object.keys(queue.backports[0]).sort(), ["number", "reason", "status", "target", "url"], "only what the page shows");
		const text = JSON.stringify(queue);
		assert.equal(text.includes(TOKEN), false, "no token leaves for the page");
		assert.equal(text.includes("user:"), false, "no URL credential");
		assert.match(queue.backports[0].reason, /\*\*\*/);
	});
});
