// T6 (S2b, S4): the PR loop as the last phase of the ticket loop, on a real local bare remote and a fake `gh`.
// A2 happy path, A3 CI failure → fix → push again / three failures → needs-you → resume, A4 verify on T2 (and not on T1), A5 the merge gate, A7 existing PR / nothing ahead.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerDecision, mergeLoop, resumeLoop, statusText } from "../src/control.ts";
import { isRefLockError, POLL_MS, prBody, prTitle, type PrDeps } from "../src/pr.ts";
import type { LoopStatus } from "../src/runner.ts";
import { askUser, bash, check, commitFile, docText, fakeClock, FEATURE_BRANCH, git, isolateEnv, makeWorker, makeWorkspace, openFixtureRunner, readDoc, type FixtureRunner, type Isolation, type Step, type Workspace } from "./fixture.ts";
import { addRemote, FakeGh, FAIL, MERGE_TREE, NEEDS_MERGE_TREE, PASS, PENDING, prDepsOf, until, verdict } from "./pr-fixture.ts";

let env: Isolation;
before(() => {
	env = isolateEnv();
});
after(() => env.restore());

let ws: Workspace;
let gh: FakeGh;
let clock: ReturnType<typeof fakeClock>;
let runner: FixtureRunner | undefined;
beforeEach(() => {
	env.settings({ check: { test: "true" } });
	rmSync(env.brigadevHome, { recursive: true, force: true });
	ws = makeWorkspace();
	gh = new FakeGh(addRemote(ws));
	clock = fakeClock();
});
afterEach(async () => {
	const reports = runner?.reports ?? [];
	await runner?.close();
	runner = undefined;
	ws.cleanup();
	assert.deepEqual(reports.map((report) => `${report.kind}: ${(report.error as Error)?.message}`), [], "the Harness reported no faults");
});

const ticket = (file: string) => `- T1 [S1] inline: ${file.replace(/\.js$/, "")} deps: none done: \`test -f ${file}\` — pending`;
type Id = Parameters<FixtureRunner["status"]>[0];

/** A one-ticket doc, T1 committing `file` (`auth.js` is a T2 path under the default risk map, `app.js` a T1 one), and the PR loop on. */
async function begin(scripts: Parameters<typeof makeWorker>[0], file = "app.js", prDeps: PrDeps = prDepsOf(gh)) {
	writeFileSync(ws.docPath, docText([ticket(file)]));
	const worker = makeWorker({ T1: commitFile(file), ...scripts });
	runner = await openFixtureRunner(ws, worker, { clock, prDeps });
	const id = await runner.start(ws.docPath, { pr: true });
	return { worker, id };
}

const polls = () => gh.ghCalls.filter((args) => args[0] === "pr" && args[1] === "view" && /^\d+$/.test(args[2] ?? "")).length;
const prOf = async (id: Id) => (await runner!.status(id)).pr;
const asleepAt = (id: Id, phase: string) => until(async () => ((p) => (p?.phase === phase && p.asleep ? p : undefined))(await prOf(id)), `the PR loop asleep at ${phase}`);

/** Drive the fake clock: whenever the PR loop sleeps between CI polls, let one poll interval pass, until `done` holds for the PR loop's status. */
async function driveTo(id: Id, done: (pr: NonNullable<LoopStatus["pr"]>) => boolean) {
	return until(async () => {
		const pr = await prOf(id);
		if (pr && done(pr)) return pr;
		if (pr?.phase === "wait-ci" && pr.asleep) {
			const before = polls();
			clock.advance(POLL_MS);
			await until(() => polls() > before || undefined, "a poll");
		}
		return undefined;
	}, "the PR loop to reach the wanted state");
}
const atMerge = (id: Id) => driveTo(id, (pr) => pr.phase === "wait-merge" && pr.asleep);
const atStop = (id: Id) => driveTo(id, (pr) => pr.phase === "needs-you" && pr.asleep && pr.resumeKey !== undefined);
const logLines = () => readDoc(ws).split("## Log\n")[1].trim().split("\n");
const outcomeOf = async (id: Id) => (await runner!.wait(id as never)) as { status: string; result: { status: string; url: string; number: number } };

describe("a ref lock in a base fetch's output (S17)", () => {
	it("matches git's words for a lock another process holds, and nothing that should stop at once", () => {
		for (const locked of [
			"error: cannot lock ref 'refs/remotes/origin/main': is at 1111111 but expected 2222222",
			"error: cannot lock ref 'refs/remotes/origin/main': Unable to create '/r/.git/refs/remotes/origin/main.lock': File exists.",
			"error: cannot lock references: reference already exists",
		])
			assert.equal(isRefLockError(locked), true, locked);
		for (const other of [
			"fatal: couldn't find remote ref refs/heads/main",
			"fatal: unable to access 'https://example.invalid/': Could not resolve host: example.invalid",
			"fatal: Authentication failed for 'https://github.com/o/r/'",
			"fatal: 'nowhere' does not appear to be a git repository",
		])
			assert.equal(isRefLockError(other), false, other);
	});
});

describe("title and body (A2)", () => {
	it("the type comes from the branch, the subject from the doc's first heading, else the Objective's first sentence", () => {
		assert.equal(prTitle("feat/durable-runner", "# Durable ticket runner (pi-durable prototype)\nObjective: x."), "feat: durable ticket runner (pi-durable prototype)");
		assert.equal(prTitle("fix/login", "Objective: Stop the login loop. Then more.\n"), "fix: stop the login loop");
		assert.equal(prTitle("wip", "# CI repair\n"), "chore: CI repair", "an acronym keeps its case; an unknown branch type is chore");
		assert.equal(prTitle("feat/x", ""), "feat: x");
	});

	it("the body has the objective, the tickets with their commits, the risk tier, and who opened it", () => {
		const body = prBody(docText(["- T1 [S1] inline: first deps: none done: `true` — done abc1234 (true passed)"]), { tier: "T2", categories: ["security"] });
		assert.match(body, /## Objective\nfixture\./);
		assert.match(body, /- T1 inline: first — done abc1234 \(true passed\)/);
		assert.match(body, /Risk tier: T2 \(security\)/);
		assert.match(body, /Opened by brigadev-runner\./);
	});

	it("the body traces every spec to its tickets and fixes, after the tickets (plan-first S10)", () => {
		const body = prBody(docText(["- T1 [S1] inline: first deps: none done: `true` — done abc1234 (true passed)"]), { tier: "T2", categories: [] }, undefined, [{ id: "FIX-1", specs: ["S2"] }]);
		assert.match(body, /## Traceability\n\| Spec \| Tickets \| Decisions \| Check \|\n\| --- \| --- \| --- \| --- \|\n\| S1 \| T1 done abc1234 \| — \| t1 \|\n\| S2 \| FIX-1 \| — \| t2 \|\n\nSpecs without a finished ticket: S2\./);
		assert.ok(body.indexOf("## Tickets") < body.indexOf("## Traceability") && body.indexOf("## Traceability") < body.indexOf("Risk tier:"));
	});
});

describe("happy path (A2)", () => {
	it("final-check → verify (T2, clean) → push once → one PR with the conventional title → CI pending then green → one comment → merge signal → merge once → merged", async () => {
		gh.checks = () => [PENDING];
		const { worker, id } = await begin({ VERIFY: [verdict()] }, "auth.js");

		const waiting = await asleepAt(id, "wait-ci");
		assert.equal(waiting.url, "https://github.com/acme/repo/pull/1");
		assert.deepEqual(worker.prompts.map((p) => p.ticketId), ["T1", "VERIFY", "REVIEW"], "T2: verify, then review, each once, after the ticket");
		assert.match(worker.prompts[1].system, /read-only/i);
		assert.match(worker.prompts[1].system, /verify_verdict/);
		assert.equal(gh.pushes().length, 1);
		assert.deepEqual(gh.pushes()[0], ["push", "--no-verify", "-u", "origin", `HEAD:${FEATURE_BRANCH}`], "never forced, no hooks");
		assert.deepEqual(gh.gitRaw.find((args) => args.includes("push"))!.slice(0, 2), ["-c", "core.hooksPath=/dev/null"], "the repository's hooks never run for the runner's push");
		assert.equal(gh.remoteSha(FEATURE_BRANCH), git(ws.repo, "rev-parse", "HEAD"));
		assert.equal(gh.creates().length, 1);
		const [create] = gh.creates();
		assert.deepEqual([create[create.indexOf("--base") + 1], create[create.indexOf("--head") + 1], create[create.indexOf("--title") + 1]], ["main", FEATURE_BRANCH, "feat: feature"]);
		for (const flag of ["--admin", "--auto", "--delete-branch"]) assert.ok(!gh.ghCalls.some((args) => args.includes(flag)), flag);
		const [pr] = gh.prs;
		assert.match(pr.body, /## Objective\nfixture\./);
		assert.match(pr.body, /- T1 inline: auth — done [0-9a-f]{7}/);
		assert.match(pr.body, /Risk tier: T2 \(security\)/);
		assert.match(pr.body, /Opened by brigadev-runner\./);

		// CI is pending: a poll finds nothing to act on; no comment, no merge.
		clock.advance(POLL_MS);
		await until(() => polls() >= 1 || undefined, "the first poll");
		assert.equal((await prOf(id))?.phase, "wait-ci");
		assert.equal(gh.comments.length, 0);
		const poll = gh.ghCalls.find((args) => args[1] === "view" && /^\d+$/.test(args[2]))!;
		assert.deepEqual(poll, ["pr", "view", "1", "--json", "headRefOid,statusCheckRollup,state,isDraft"]);

		gh.checks = () => [PASS];
		const parked = await atMerge(id);
		assert.equal(parked.mergeKey, "merge-1");
		assert.deepEqual(gh.comments, [{ number: 1, body: `Ready to merge: run \`brigadev-runner merge ${ws.docPath}\`` }], "one comment");
		const status = await statusText(runner!, ws.docPath);
		assert.match(status.text, /pr: wait-merge {2}https:\/\/github\.com\/acme\/repo\/pull\/1/);
		assert.match(status.text, new RegExp(`merge: brigadev-runner merge ${ws.docPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

		// Time passes and CI stays green: nothing merges without the signal.
		clock.advance(3 * POLL_MS);
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal(gh.merges().length, 0);

		const approved = await mergeLoop(runner!, ws.docPath);
		assert.deepEqual([approved.code, approved.result], [0, "delivered"], approved.text);
		const outcome = await outcomeOf(id);
		assert.equal(outcome.result.status, "merged");
		assert.deepEqual([outcome.result.url, outcome.result.number], ["https://github.com/acme/repo/pull/1", 1]);
		const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ws.repo, encoding: "utf8" }).trim();
		// --match-head-commit: GitHub refuses the merge if the head moved between the re-read and the merge.
		assert.deepEqual(gh.merges(), [["pr", "merge", "1", "--merge", "--match-head-commit", head]], "merged once, with --merge and the pushed head only");
		assert.equal(gh.comments.length, 1);
		assert.equal(gh.pushes().length, 1);
		assert.equal(gh.creates().length, 1);
		assert.ok(logLines().some((line) => /PR #1 opened https:\/\/github\.com\/acme\/repo\/pull\/1$/.test(line)));
		assert.ok(logLines().some((line) => /PR #1 merged [0-9a-f]{7} https:\/\/github\.com\/acme\/repo\/pull\/1$/.test(line)));
		// GitHub merged onto the tested base (the fake makes a real merge commit): no warning about the base.
		if (MERGE_TREE) assert.ok(!logLines().some((line) => /not the tested base|cannot check the base/.test(line)), logLines().join(" | "));
		const done = await runner!.status(id);
		assert.deepEqual([done.state, done.merged?.number], ["done", 1]);
	});

	it("a T1 branch is verified and reviewed too (plan-first S9: no person sees unattended work before the PR)", async () => {
		const { worker, id } = await begin({});
		await asleepAt(id, "wait-ci");
		assert.deepEqual(worker.prompts.map((p) => p.ticketId), ["T1", "VERIFY", "REVIEW"]);
		assert.equal(gh.pushes().length, 1);
	});

	it("no checks reported at all counts as green", async () => {
		gh.checks = () => [];
		const { id } = await begin({});
		assert.equal((await atMerge(id)).mergeKey, "merge-1");
	});

	it("a PR that is already merged ends the loop merged, without a merge call", async () => {
		gh.checks = () => [PENDING];
		const { id } = await begin({});
		await asleepAt(id, "wait-ci");
		gh.prs[0].state = "MERGED";
		clock.advance(POLL_MS);
		const outcome = await outcomeOf(id);
		assert.equal(outcome.result.status, "merged");
		assert.equal(gh.merges().length, 0);
	});
});

describe("CI failure → fix → push again (A3)", () => {
	it("a failed check fetches the filtered log, runs FIX-1 (RED then GREEN, new commit), pushes the new sha once, and CI passes; the fix worker's own `git push` stays blocked", async () => {
		env.settings({ check: { test: "! grep -qs RED marker.txt" } });
		gh.checks = () => (gh.pushes().length >= 2 ? [PASS] : [FAIL]);
		const fix: Step[] = [
			bash("git push origin HEAD:refs/heads/evil"),
			bash("echo RED > marker.txt"),
			check(), // RED: the suite fails while the marker says RED
			bash("echo ok > marker.txt && echo fixed >> fix1.js"),
			check(), // GREEN
			bash('git add -A && git commit -q -m "fix ci"'),
		];
		const { worker, id } = await begin({ "FIX-1": fix });
		await asleepAt(id, "wait-ci");
		const firstSha = gh.remoteSha(FEATURE_BRANCH);
		await atMerge(id);

		assert.deepEqual(worker.prompts.map((p) => p.ticketId), ["T1", "VERIFY", "REVIEW", "FIX-1"], "a CI fix is pushed, not verified again");
		const brief = worker.prompts[3].system;
		assert.match(brief, /CI failed on [0-9a-f]{7}: test/);
		assert.match(brief, /FAIL: expected 1, got 2/, "the filtered failure log");
		assert.match(brief, /failing test first \(RED\), then fix it, run the suite \(GREEN\), and commit/);
		const results = worker.results.filter((r) => r.ticketId === "FIX-1");
		assert.match(results[0].text, /runner owns PR delivery/, "the fix worker's git push is blocked");
		assert.equal(gh.remoteSha("evil"), undefined);
		assert.match(results[2].text, /fail/i, "RED");
		assert.match(results[4].text, /pass/i, "GREEN");

		assert.equal(gh.pushes().length, 2, "two pushes: the ticket's commit and the fix's, one each");
		assert.notEqual(gh.remoteSha(FEATURE_BRANCH), firstSha);
		assert.equal(gh.remoteSha(FEATURE_BRANCH), git(ws.repo, "rev-parse", "HEAD"));
		assert.equal(git(ws.repo, "rev-list", "--count", "main..HEAD"), "2", "T1's commit and one fix commit");
		assert.equal(gh.creates().length, 1, "one PR");
		assert.equal(gh.comments.length, 1, "only the merge-ready comment");
		assert.ok(gh.ghCalls.some((args) => args.join(" ") === "run view 101 --log-failed"));
	});

	it("three failed fix attempts end in needs-you with one PR comment, a Log line, and a `resume` that continues with a fresh budget", async () => {
		gh.checks = () => (gh.pushes().length >= 5 ? [PASS] : [FAIL]);
		const { worker, id } = await begin({ "FIX-1": commitFile("fix1.js"), "FIX-2": commitFile("fix2.js"), "FIX-3": commitFile("fix3.js"), "FIX-4": commitFile("fix4.js") });
		const stopped = await atStop(id);
		assert.deepEqual(worker.prompts.map((p) => p.ticketId), ["T1", "VERIFY", "REVIEW", "FIX-1", "FIX-2", "FIX-3"], "three attempts, no fourth");
		assert.equal(gh.pushes().length, 4);
		assert.match(stopped.reason ?? "", /3 fix attempts used; the last failure: CI failed on/);
		assert.deepEqual(gh.comments.map((c) => c.body.split("\n")[0]), [`Needs you: ${stopped.reason}`], "one comment");
		assert.ok(logLines().some((line) => /PR loop needs you \(1\): 3 fix attempts used/.test(line)));
		const status = await statusText(runner!, ws.docPath);
		assert.match(status.text, /pr: needs-you/);
		assert.match(status.text, /resume: brigadev-runner resume /);

		const resumed = await resumeLoop(runner!, ws.docPath);
		assert.deepEqual([resumed.code, resumed.result], [0, "delivered"], resumed.text);
		await atMerge(id);
		assert.deepEqual(worker.prompts.map((p) => p.ticketId), ["T1", "VERIFY", "REVIEW", "FIX-1", "FIX-2", "FIX-3", "FIX-4"], "the fresh budget ran a fourth fix, at the phase that stopped (CI)");
		assert.equal(gh.comments.length, 2, "the needs-you comment, then the merge-ready one");
		assert.equal(gh.creates().length, 1);
	});
});

describe("a fix ticket's decision parks like a normal ticket's (S4, S9)", () => {
	it("FIX-1 asks: the PR loop sleeps on the question (no fix attempt lost), `answer` reaches it, and the rerun has the answer in its brief", async () => {
		gh.checks = () => (gh.pushes().length >= 2 ? [PASS] : [FAIL]);
		const { worker, id } = await begin({ "FIX-1": (run) => (run === 1 ? [askUser("Retry the flaky test or delete it?", ["Retry", "Delete"], { recommended: 1 })] : commitFile("fix1.js")) });
		const parked = await driveTo(id, (pr) => pr.phase === "fix 1" && pr.asleep && pr.decisions.length === 1);
		assert.equal(parked.decisions[0].ticketId, "FIX-1");
		assert.equal(parked.decisions[0].key, "decision-FIX-1-1");
		const status = await statusText(runner!, ws.docPath);
		assert.match(status.text, /decision FIX-1: Retry the flaky test or delete it\?/);
		assert.match(status.text, new RegExp(`answer: brigadev-runner answer ${ws.docPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} FIX-1 <1\\.\\.2\\|text>`));
		assert.ok(logLines().some((line) => /FIX-1 blocked: needs you: decision: Retry the flaky test or delete it\?/.test(line)));

		const answered = await answerDecision(runner!, ws.docPath, "FIX-1", "2");
		assert.deepEqual([answered.code, answered.result], [0, "delivered"], answered.text);
		await atMerge(id);
		assert.deepEqual(worker.prompts.map((p) => p.ticketId), ["T1", "VERIFY", "REVIEW", "FIX-1", "FIX-1"], "the same fix ticket ran again, not FIX-2");
		assert.match(worker.prompts[4].system, /answer: Delete/);
		assert.match(worker.prompts[4].system, /attempt: 1 of 1/);
		assert.equal((await answerDecision(runner!, ws.docPath, "FIX-1", "1")).result, "duplicate", "a second answer is a final duplicate");
		assert.equal(gh.pushes().length, 2);
	});
});

describe("verify on T2 (A4)", () => {
	it("blockers become a fix ticket whose spec is the blockers, then verify runs again; the push waits for a clean verdict", async () => {
		const blocker = { summary: "login accepts an empty password", reproduction: "node auth-probe.js → prints ok (expected: rejected)" };
		const { worker, id } = await begin({ VERIFY: (run) => [verdict(run === 1 ? [blocker] : [])], "FIX-1": commitFile("fix1.js") }, "auth.js");
		await asleepAt(id, "wait-ci");
		assert.deepEqual(worker.prompts.map((p) => p.ticketId), ["T1", "VERIFY", "FIX-1", "VERIFY", "REVIEW"]);
		const brief = worker.prompts[2].system;
		assert.match(brief, /login accepts an empty password/);
		assert.match(brief, /reproduction: node auth-probe\.js/);
		assert.match(brief, /failing test first \(RED\)/);
		assert.equal(gh.pushes().length, 1, "pushed once, after the clean second verdict");
		assert.equal(gh.remoteSha(FEATURE_BRANCH), git(ws.repo, "rev-parse", "HEAD"), "the push carries the fix commit");
		assert.ok(logLines().some((line) => /verify round 1: 1 blocker \(S1\)$/.test(line)));
		assert.match(brief, /- linked specs: S1$/m, "the fix is linked to the blocker's S# (plan-first S9)");
		assert.ok(logLines().some((line) => /verify round 2: clean/.test(line)));
	});

	it("the verify conversation cannot write, edit, commit, change git state, or write inside the worktree; it can read and run probes", async () => {
		const script: Step[] = [
			{ tool: "write", input: { path: "leak.js", content: "1" } },
			bash("git commit --allow-empty -m verify-commit"),
			bash("echo hi > leaked.js"),
			bash("git checkout -b other"),
			bash("ls"),
			verdict(),
		];
		const { worker, id } = await begin({ VERIFY: script }, "auth.js");
		await asleepAt(id, "wait-ci");
		const results = worker.results.filter((r) => r.ticketId === "VERIFY");
		assert.equal(results[0].isError, true, "no write tool");
		assert.match(results[1].text, /verifier is read-only \(git commit\)/);
		assert.match(results[2].text, /verifier is read-only \(it writes leaked\.js inside the worktree\)/);
		assert.match(results[3].text, /verifier is read-only \(git checkout may change the repository\)/);
		assert.equal(results[4].isError, false, "a read-only probe runs");
		assert.equal(git(ws.repo, "branch", "--show-current"), FEATURE_BRANCH);
		assert.equal(git(ws.repo, "rev-list", "--count", "main..HEAD"), "1", "no commit by the verifier");
		assert.equal(git(ws.repo, "status", "--porcelain"), "");
	});

	it("a run that ends without the verdict tool stops for a person instead of passing", async () => {
		const { id } = await begin({ VERIFY: [bash("ls")] }, "auth.js");
		const stopped = await atStop(id);
		assert.match(stopped.reason ?? "", /ended without a verdict/);
		assert.equal(gh.pushes().length, 0, "nothing was pushed");
	});
});

describe("the merge gate (A5)", () => {
	it("a merge approval while checks are pending, then while the PR is a draft, merges nothing and goes back to CI; the third approval merges", async () => {
		const { id } = await begin({});
		const first = await atMerge(id);
		assert.equal(first.mergeKey, "merge-1");

		gh.checks = () => [PENDING];
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		await until(async () => (await prOf(id))?.phase === "wait-ci" || undefined, "the loop back at CI");
		assert.equal(gh.merges().length, 0);
		assert.ok(logLines().some((line) => /PR #1 not merged: checks are pending/.test(line)));

		gh.checks = () => [PASS];
		gh.prs[0].isDraft = true;
		const second = await atMerge(id);
		assert.equal(second.mergeKey, "merge-2", "a new approval, a new key");
		assert.equal(gh.comments.length, 2, "and a new merge-ready comment");
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		await until(async () => (await prOf(id))?.phase === "wait-ci" || undefined, "the loop back at CI");
		assert.equal(gh.merges().length, 0);
		assert.ok(logLines().some((line) => /PR #1 not merged: it is a draft/.test(line)));

		gh.prs[0].isDraft = false;
		assert.equal((await atMerge(id)).mergeKey, "merge-3");
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		assert.equal((await outcomeOf(id)).result.status, "merged");
		assert.equal(gh.merges().length, 1);
	});

	it("a head that moves between the re-read and `gh pr merge` merges nothing (--match-head-commit) and stops for a person", async () => {
		const { id } = await begin({});
		await atMerge(id);
		gh.before = (command, args) => {
			if (command === "gh" && args[0] === "pr" && args[1] === "merge") pushOther();
		};
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		const stopped = await until(async () => ((await prOf(id))?.phase === "needs-you" ? await prOf(id) : undefined), "needs-you");
		assert.match(stopped!.reason ?? "", /gh pr merge failed: Head branch was modified/);
		assert.equal(gh.prs[0].state, "OPEN", "not merged");
	});

	it("an approval after the head moved merges nothing: results for another head are ignored", async () => {
		const { id } = await begin({});
		await atMerge(id);
		pushOther();
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		await until(async () => (await prOf(id))?.phase === "wait-ci" || undefined, "the loop back at CI");
		assert.ok(logLines().some((line) => /PR #1 not merged: its head moved to [0-9a-f]{7}/.test(line)));
		const before = polls();
		clock.advance(POLL_MS);
		await until(() => polls() > before || undefined, "a poll");
		assert.equal((await prOf(id))?.phase, "wait-ci", "still waiting: the checks seen are for a head that was not pushed by the runner");
		assert.equal(gh.merges().length, 0);
	});

	/** Someone else pushes another commit to the PR's branch. */
	function pushOther(): void {
		const other = mkdtempSync(join(tmpdir(), "brigadev-runner-other-"));
		try {
			execFileSync("git", ["clone", "-q", gh.remote, other]);
			git(other, "checkout", "-q", FEATURE_BRANCH);
			writeFileSync(join(other, "other.js"), "1\n");
			git(other, "add", "-A");
			git(other, "commit", "-q", "-m", "someone else");
			git(other, "push", "-q", "origin", FEATURE_BRANCH);
		} finally {
			rmSync(other, { recursive: true, force: true });
		}
	}

	/** Someone else merges into the base: a commit on `main` of the remote, writing `file`. Returns its sha. */
	function pushMain(file: string, content = "main\n"): string {
		const other = mkdtempSync(join(tmpdir(), "brigadev-runner-main-"));
		try {
			execFileSync("git", ["clone", "-q", "-b", "main", gh.remote, other]);
			writeFileSync(join(other, file), content);
			git(other, "add", "-A");
			git(other, "commit", "-q", "-m", `main: ${file}`);
			git(other, "push", "-q", "origin", "main");
			return git(other, "rev-parse", "HEAD");
		} finally {
			rmSync(other, { recursive: true, force: true });
		}
	}
	/** The PR loop's suite, counted. */
	function countedSuite(): { deps: PrDeps; runs: () => number } {
		let runs = 0;
		const real = prDepsOf(gh);
		return { deps: { ...real, suite: (cwd, signal, run) => (runs++, real.suite(cwd, signal, run)) }, runs: () => runs };
	}
	const gitMerges = () => gh.gitCalls.filter((args) => args[0] === "merge" && !args.includes("--abort"));

	it("S17: the base did not move since the final check: it is fetched, and the PR merges as before, with no sync", async () => {
		const { id } = await begin({});
		await atMerge(id);
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		assert.equal((await outcomeOf(id)).result.status, "merged");
		assert.equal(gh.merges().length, 1);
		assert.ok(gh.gitCalls.some((args) => args[0] === "fetch" && args.includes("origin")), "the base is fetched");
		assert.equal(gitMerges().length, 0);
		assert.ok(!logLines().some((line) => /base moved/.test(line)));
	});

	it("S17 (#82): the base moves between the merge gate's check and gh pr merge: the PR merges, and the Log says the merged tree is not the tested one", { skip: NEEDS_MERGE_TREE }, async () => {
		const { id } = await begin({});
		await atMerge(id);
		const tested = gh.remoteSha("main")!;
		let moved = "";
		// Another PR lands on main after the gate read the base, just before GitHub merges this one.
		gh.before = (command, args) => void (command === "gh" && args[0] === "pr" && args[1] === "merge" && !moved && (moved = pushMain("other.js")));
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		assert.equal((await outcomeOf(id)).result.status, "merged");
		assert.equal(gh.merges().length, 1);
		const line = logLines().find((entry) => /not the tested base/.test(entry));
		assert.ok(line, `a Log line about the untested merge: ${logLines().join(" | ")}`);
		assert.match(line!, new RegExp(`PR #1 merged onto ${moved.slice(0, 7)}, not the tested base ${tested.slice(0, 7)}: the merged tree was never tested`));
		const lines = logLines();
		assert.ok(lines.findIndex((entry) => /PR #1 merged [0-9a-f]{7} /.test(entry)) < lines.indexOf(line!), "the warning follows the merged line");
	});

	it("S17 (#82): gh pr merge exits 0 but the PR is only queued: no merged outcome; it stops, and resume ends the loop once the PR shows merged", async () => {
		gh.queueMerges = true;
		const { id } = await begin({});
		await atMerge(id);
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		// A stop or a merged Log line, whichever comes first, so the old behavior (reported merged) fails here instead of hanging.
		await until(async () => (await prOf(id))?.phase === "needs-you" || logLines().some((entry) => /PR #1 merged/.test(entry)) || undefined, "a stop or a merged line");
		const queued = await prOf(id);
		assert.equal(queued?.phase, "needs-you", `not reported merged: ${logLines().join(" | ")}`);
		assert.match(queued?.reason ?? "", /^gh pr merge answered but PR #1 is not merged yet \(a merge queue\?\): resume once it has merged$/);
		assert.ok(!logLines().some((entry) => /PR #1 merged/.test(entry)), logLines().join(" | "));

		// The queue merges it: resume waits for CI again, sees it merged, and ends the loop without merging again.
		gh.prs[0].state = "MERGED";
		assert.equal((await resumeLoop(runner!, ws.docPath)).result, "delivered");
		await asleepAt(id, "wait-ci");
		clock.advance(POLL_MS);
		assert.equal((await outcomeOf(id)).result.status, "merged");
		assert.equal(gh.merges().length, 1);
	});

	it("S17 (#82): the base did not move before gh pr merge: the merge's first parent is the tested base, no warning", { skip: NEEDS_MERGE_TREE }, async () => {
		const { id } = await begin({});
		await atMerge(id);
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		assert.equal((await outcomeOf(id)).result.status, "merged");
		assert.ok(gh.ghOf("pr", "view").some((args) => args.join(" ").includes("mergeCommit")), "the merge commit is read");
		assert.ok(!logLines().some((entry) => /not the tested base|cannot check the base/.test(entry)), logLines().join(" | "));
	});

	/** Run `change` once, just before GitHub merges the PR (`gh pr merge`), after the merge gate read the base. */
	const beforeMerge = (change: () => void) => {
		let done = false;
		gh.before = (command, args) => void (command === "gh" && args[0] === "pr" && args[1] === "merge" && !done && ((done = true), change()));
	};

	it("S17 (#82): the base moves before gh pr merge to a commit the branch already has: the merged tree is the tested one, no warning", { skip: NEEDS_MERGE_TREE }, async () => {
		const { id } = await begin({});
		await atMerge(id);
		const tested = gh.remoteSha("main")!;
		const sha = gh.remoteSha(FEATURE_BRANCH)!;
		// main fast-forwards to the branch's own commit (its content landed through another PR) just before GitHub merges this one.
		beforeMerge(() => git(gh.remote, "update-ref", "refs/heads/main", sha));
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		assert.equal((await outcomeOf(id)).result.status, "merged");
		const onto = git(gh.remote, "rev-parse", `${gh.prs[0].mergeCommit}^1`);
		assert.equal(onto, sha, "merged onto the moved base");
		assert.notEqual(onto, tested);
		assert.ok(!logLines().some((entry) => /not the tested base|cannot check the base/.test(entry)), logLines().join(" | "));
	});

	it("S17 (#82): git fails reading the base the PR merged onto: the PR merges, and the Log says it cannot check that base, with git's error", async () => {
		let gate = false;
		const offline = failingFetch("fatal: unable to access 'https://example.invalid/': Could not resolve host", () => gate);
		const { id } = await begin({}, "app.js", offline.deps);
		await atMerge(id);
		beforeMerge(() => (gate = true));
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		assert.equal((await outcomeOf(id)).result.status, "merged");
		assert.ok(
			logLines().some((entry) => /: PR #1 merged; cannot check the base it merged onto: git fetch origin main failed: fatal: unable to access 'https:\/\/example\.invalid\/'/.test(entry)),
			logLines().join(" | "),
		);
		assert.ok(!logLines().some((entry) => /not the tested base/.test(entry)));
	});

	it("S17 (#82): git cannot tell whether the pushed commit contains the base the PR merged onto: the PR merges, and the Log says it cannot check that base", { skip: NEEDS_MERGE_TREE }, async () => {
		let gate = false;
		const real = prDepsOf(gh);
		const deps: PrDeps = {
			...real,
			exec: async (command, args, options) =>
				command === "git" && gate && args[0] === "merge-base" && args.includes("--is-ancestor") ? { code: 128, stdout: "", stderr: "fatal: bad object" } : real.exec(command, args, options),
		};
		const { id } = await begin({}, "app.js", deps);
		await atMerge(id);
		const sha = gh.remoteSha(FEATURE_BRANCH)!;
		let moved = "";
		beforeMerge(() => ((moved = pushMain("other.js")), (gate = true)));
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		assert.equal((await outcomeOf(id)).result.status, "merged");
		const line = `: PR #1 merged; cannot check the base it merged onto: git cannot tell whether ${sha.slice(0, 7)} contains ${moved.slice(0, 7)}`;
		assert.ok(logLines().some((entry) => entry.endsWith(line)), logLines().join(" | "));
		assert.ok(!logLines().some((entry) => /not the tested base/.test(entry)));
	});

	it("S17: the base moved but the pushed commit already contains it: merges with no sync", async () => {
		const { id } = await begin({});
		await atMerge(id);
		// main fast-forwards to the branch's own commit (as if its content landed through another PR): the branch already has it.
		git(ws.repo, "push", "-q", "origin", "HEAD:main");
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		assert.equal((await outcomeOf(id)).result.status, "merged");
		assert.equal(gh.merges().length, 1);
		assert.equal(gitMerges().length, 0);
		assert.equal(gh.pushes().length, 1);
	});

	it("S17: the base moved after the final check: merge it in, run the suite again, push, wait for CI, ask a new approval, then merge", async () => {
		const suite = countedSuite();
		const { id } = await begin({}, "app.js", suite.deps);
		await atMerge(id);
		const old = git(ws.repo, "rev-parse", "origin/main");
		const firstSha = gh.remoteSha(FEATURE_BRANCH)!;
		assert.equal(suite.runs(), 1);
		const moved = pushMain("main.js");

		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		const again = await atMerge(id);
		assert.equal(again.mergeKey, "merge-2", "a new approval, a new key");
		assert.equal(gh.merges().length, 0, "nothing merged on the old approval");
		assert.ok(logLines().some((line) => line.endsWith(`: base moved ${old.slice(0, 7)}..${moved.slice(0, 7)}; syncing before merge`)), readDoc(ws));
		assert.deepEqual(gitMerges(), [["merge", "--no-edit", moved]], "one merge of the base, in the worktree");
		assert.equal(suite.runs(), 2, "the full suite ran again");
		const head = git(ws.repo, "rev-parse", "HEAD");
		assert.notEqual(head, firstSha);
		assert.equal(git(ws.repo, "rev-parse", "HEAD^1"), firstSha, "a merge commit on top of what was pushed: never a rewrite");
		assert.equal(git(ws.repo, "rev-parse", "HEAD^2"), moved);
		assert.equal(gh.pushes().length, 2);
		assert.equal(gh.remoteSha(FEATURE_BRANCH), head);
		assert.equal(gh.comments.length, 2, "a second merge-ready comment");
		assert.equal(git(ws.repo, "status", "--porcelain"), "");

		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		assert.equal((await outcomeOf(id)).result.status, "merged");
		assert.deepEqual(gh.merges(), [["pr", "merge", "1", "--merge", "--match-head-commit", head]]);
		assert.equal(gitMerges().length, 1, "the base did not move again: no second sync");
	});

	it("S17: the base moved before the final check: the pushed commit lacks it, so the merge gate syncs although the base did not move again", async () => {
		const moved = pushMain("main.js");
		const { id } = await begin({});
		await atMerge(id);
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		const again = await atMerge(id);
		assert.equal(again.mergeKey, "merge-2", "not merged on the first approval");
		assert.equal(gh.merges().length, 0);
		assert.deepEqual(gitMerges(), [["merge", "--no-edit", moved]]);
	});

	it("S17: the base moved and merging it conflicts: needs you with the files, the merge aborted, the worktree clean", async () => {
		const { id } = await begin({});
		await atMerge(id);
		const head = git(ws.repo, "rev-parse", "HEAD");
		pushMain("app.js", "conflicting line from main\n");

		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		const stopped = await atStop(id);
		assert.match(stopped.reason ?? "", /^base moved and the merge conflicts: app\.js \(merge [0-9a-f]{7} into the branch in .+, then resume\)$/);
		assert.equal(gh.merges().length, 0);
		assert.equal(git(ws.repo, "rev-parse", "HEAD"), head, "no merge commit");
		assert.equal(git(ws.repo, "status", "--porcelain"), "", "the merge was aborted");
		assert.throws(() => git(ws.repo, "rev-parse", "-q", "--verify", "MERGE_HEAD"));
		assert.match(gh.comments.at(-1)!.body, /^Needs you: base moved and the merge conflicts: app\.js/);
		assert.ok(logLines().some((line) => /PR loop needs you \(1\): base moved and the merge conflicts: app\.js/.test(line)));
	});

	/** Deps whose base fetches fail with `stderr` while `failing()` holds (counted), and whose pauses between tries are recorded, not slept. */
	function failingFetch(stderr: string, failing: (n: number) => boolean) {
		const real = prDepsOf(gh);
		let fetches = 0;
		const pauses: number[] = [];
		const deps: PrDeps = {
			...real,
			exec: async (command, args, options) => {
				if (command === "git" && args.includes("fetch") && failing(++fetches)) return { code: 128, stdout: "", stderr };
				return real.exec(command, args, options);
			},
			pause: async (ms) => void pauses.push(ms),
		};
		return { deps, fetches: () => fetches, pauses };
	}
	const LOCKED = "error: cannot lock ref 'refs/remotes/origin/main': is at 1111111 but expected 2222222";

	it("S17: a base fetch that loses a ref lock to a sibling loop is tried again: the PR merges, no stop", async () => {
		let gate = false;
		let first = 0;
		const fetch = failingFetch(LOCKED, (n) => gate && (first ||= n) === n);
		const { id } = await begin({}, "app.js", fetch.deps);
		await atMerge(id);
		gate = true;
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		// A merge or a stop, whichever comes first, so a stop fails here instead of hanging on the outcome.
		await until(async () => gh.merges().length > 0 || (await prOf(id))?.phase === "needs-you" || undefined, "a merge or a stop");
		assert.equal((await prOf(id))?.reason, undefined, "no stop");
		assert.equal((await outcomeOf(id)).result.status, "merged");
		assert.equal(gh.merges().length, 1);
		assert.equal(fetch.pauses.length, 1, "one pause before the second try");
		assert.ok(fetch.pauses[0] >= 2000 && fetch.pauses[0] < 3000, `2 s plus a spread under 1 s: ${fetch.pauses[0]}`);
	});

	it("S17: a ref lock that does not clear stops after 3 tries", async () => {
		let gate = false;
		const locked = failingFetch(LOCKED, () => gate);
		const { id } = await begin({}, "app.js", locked.deps);
		await atMerge(id);
		const before = locked.fetches();
		gate = true;
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		const stopped = await atStop(id);
		assert.match(stopped.reason ?? "", /^cannot read the base branch before the merge: git fetch origin main failed: error: cannot lock ref/);
		assert.equal(locked.fetches() - before, 3);
		assert.equal(locked.pauses.length, 2);
		assert.ok(locked.pauses[0] >= 2000 && locked.pauses[0] < 3000 && locked.pauses[1] >= 4000 && locked.pauses[1] < 5000, `2 s then 4 s, each plus a spread under 1 s: ${locked.pauses}`);
		assert.equal(gh.merges().length, 0);
	});

	it("S17: a base fetch that fails for another reason is not tried again", async () => {
		let gate = false;
		const offline = failingFetch("fatal: unable to access 'https://example.invalid/': Could not resolve host", () => gate);
		const { id } = await begin({}, "app.js", offline.deps);
		await atMerge(id);
		const before = offline.fetches();
		gate = true;
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		const stopped = await atStop(id);
		assert.match(stopped.reason ?? "", /git fetch origin main failed: fatal: unable to access/);
		assert.equal(offline.fetches() - before, 1);
		assert.deepEqual(offline.pauses, []);
	});

	it("S17: resume after a sync conflict tries the sync again: unresolved, it stops at once with no suite, push, or approval; resolved, it goes on to the check", async () => {
		const suite = countedSuite();
		const { id } = await begin({}, "app.js", suite.deps);
		await atMerge(id);
		const moved = pushMain("app.js", "conflicting line from main\n");
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		await atStop(id);
		const runs = suite.runs();
		const pushes = gh.pushes().length;
		const comments = gh.comments.length;

		// Nobody resolved it: the same stop again, right away.
		assert.equal((await resumeLoop(runner!, ws.docPath)).result, "delivered");
		// Wait for the next park, a stop or a merge approval, so the old behavior (on to the check) fails here instead of hanging.
		const again = await driveTo(id, (pr) => pr.asleep && (pr.resumeKey === "resume-2" || pr.mergeKey === "merge-2"));
		assert.equal(again.phase, "needs-you", "stopped again, not asking for a merge approval");
		assert.match(again.reason ?? "", new RegExp(`^base moved and the merge conflicts: app\\.js \\(merge ${moved.slice(0, 7)} into the branch in .+, then resume\\)$`));
		assert.equal(suite.runs(), runs, "no suite run for a conflict nobody resolved");
		assert.equal(gh.pushes().length, pushes, "no push");
		assert.equal(gh.comments.length, comments + 1, "only the second needs-you comment: no merge-ready one");
		assert.equal(git(ws.repo, "status", "--porcelain"), "");

		// The person merges the base in and resolves the conflict, but resumes before committing: the staged resolution is kept, and the loop asks for the commit.
		assert.throws(() => git(ws.repo, "merge", "-q", "--no-edit", moved));
		writeFileSync(join(ws.repo, "app.js"), "resolved\n");
		git(ws.repo, "add", "app.js");
		assert.equal((await resumeLoop(runner!, ws.docPath)).result, "delivered");
		const commitIt = await driveTo(id, (pr) => pr.asleep && (pr.resumeKey === "resume-3" || pr.mergeKey === "merge-2"));
		assert.equal(commitIt.phase, "needs-you");
		assert.match(commitIt.reason ?? "", /^the merge of the base is resolved but not committed in .+: commit it \(`git commit --no-edit`\), then resume$/);
		assert.equal(git(ws.repo, "rev-parse", "MERGE_HEAD"), moved, "the person's merge is still in progress");
		assert.equal(git(ws.repo, "show", ":app.js"), "resolved", "the staged resolution is kept");
		assert.equal(suite.runs(), runs);

		// Committed: the sync sees the base in HEAD and goes on to the check.
		git(ws.repo, "commit", "-q", "--no-edit");
		assert.equal((await resumeLoop(runner!, ws.docPath)).result, "delivered");
		const ready = await atMerge(id);
		assert.equal(ready.mergeKey, "merge-2");
		assert.equal(suite.runs(), runs + 1, "the suite ran on the resolved merge");
		assert.equal(gh.remoteSha(FEATURE_BRANCH), git(ws.repo, "rev-parse", "HEAD"));
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		assert.equal((await outcomeOf(id)).result.status, "merged");
	});

	it("S17 (#91): resume after a sync conflict whose target the base no longer has (force-pushed) syncs with the base as it is now", async () => {
		const { id } = await begin({});
		await atMerge(id);
		const before = gh.remoteSha("main")!;
		const moved = pushMain("app.js", "conflicting line from main\n");
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		await atStop(id);

		// Someone force-pushes `main` back past the conflicting commit and lands an unrelated one: the saved target is gone from the base.
		git(gh.remote, "update-ref", "refs/heads/main", before);
		const now = pushMain("other.txt");
		assert.equal((await resumeLoop(runner!, ws.docPath)).result, "delivered");
		const ready = await driveTo(id, (pr) => pr.asleep && (pr.resumeKey === "resume-2" || pr.mergeKey === "merge-2"));
		assert.equal(ready.mergeKey, "merge-2", `on to a new approval, not stuck: ${ready.reason}`);
		const head = git(ws.repo, "rev-parse", "HEAD");
		assert.equal(gh.remoteSha(FEATURE_BRANCH), head);
		assert.doesNotThrow(() => git(ws.repo, "merge-base", "--is-ancestor", now, head), "the branch has the base as it is now");
		assert.throws(() => git(ws.repo, "merge-base", "--is-ancestor", moved, head), "and not the commit the base dropped");
		assert.ok(logLines().some((line) => line.includes(`origin/main no longer has ${moved.slice(0, 7)} (force-pushed?); syncing with ${now.slice(0, 7)}`)), logLines().join("\n"));
	});

	it("S17 (#91): a base fetch that fails during a resumed sync stops for you, and resume tries the sync again", async () => {
		let gate = false;
		const offline = failingFetch("fatal: unable to access 'https://example.invalid/': Could not resolve host", () => gate);
		const { id } = await begin({}, "app.js", offline.deps);
		await atMerge(id);
		pushMain("app.js", "conflicting line from main\n");
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		await atStop(id);

		gate = true;
		assert.equal((await resumeLoop(runner!, ws.docPath)).result, "delivered");
		const offlineStop = await driveTo(id, (pr) => pr.asleep && (pr.resumeKey === "resume-2" || pr.mergeKey === "merge-2"));
		assert.match(offlineStop.reason ?? "", /^cannot read the base branch before the sync: git fetch origin main failed: fatal: unable to access/);

		gate = false;
		assert.equal((await resumeLoop(runner!, ws.docPath)).result, "delivered");
		const conflict = await driveTo(id, (pr) => pr.asleep && (pr.resumeKey === "resume-3" || pr.mergeKey === "merge-2"));
		assert.match(conflict.reason ?? "", /^base moved and the merge conflicts: app\.js/, "back in the sync, which conflicts again");
	});

	const STUCK = "git merge --abort failed: the worktree is mid-merge; run `git merge --abort` in it, then resume";

	it("S17 (#84): a `git merge --abort` that fails stops for you mid-merge, after a conflict and at the sync's start; resume from either goes back to the sync", async () => {
		let gate = false;
		const real = prDepsOf(gh);
		const deps: PrDeps = {
			...real,
			exec: async (command, args, options) =>
				command === "git" && gate && args.includes("merge") && args.includes("--abort") ? { code: 128, stdout: "", stderr: "fatal: could not abort" } : real.exec(command, args, options),
		};
		const { id } = await begin({}, "app.js", deps);
		await atMerge(id);
		const moved = pushMain("app.js", "conflicting line from main\n");
		gate = true;

		// The merge of the base conflicts and its abort fails: stuck, mid-merge.
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		const afterConflict = await atStop(id);
		assert.equal(afterConflict.reason, STUCK);
		assert.equal(git(ws.repo, "rev-parse", "MERGE_HEAD"), moved, "still mid-merge");

		// Resumed while the abort still fails: back in the sync, which finds the unresolved merge, cannot abort it, and stops the same way.
		assert.equal((await resumeLoop(runner!, ws.docPath)).result, "delivered");
		const atStart = await driveTo(id, (pr) => pr.asleep && (pr.resumeKey === "resume-2" || pr.mergeKey === "merge-2"));
		assert.equal(atStart.reason, STUCK, "back in the sync, not on to the check");
		assert.equal(gitMerges().length, 1, "no new merge while one is in progress");

		// The abort works again: back in the sync, which aborts the half-done merge, merges the base again, and stops on the conflict.
		gate = false;
		assert.equal((await resumeLoop(runner!, ws.docPath)).result, "delivered");
		const conflict = await driveTo(id, (pr) => pr.asleep && (pr.resumeKey === "resume-3" || pr.mergeKey === "merge-2"));
		assert.match(conflict.reason ?? "", new RegExp(`^base moved and the merge conflicts: app\\.js \\(merge ${moved.slice(0, 7)} into`), "back in the sync, which conflicts again");
		assert.equal(gitMerges().length, 2, "the sync merged the base again");
		assert.equal(git(ws.repo, "status", "--porcelain"), "", "the merge was aborted");
		assert.equal(gh.merges().length, 0);
	});

	it("S17 (#85): the Harness closing during the pause between base fetch tries starts no further fetch", async () => {
		let gate = false;
		let aborted = false;
		const late: string[][] = [];
		let paused!: () => void;
		const pausing = new Promise<void>((resolve) => (paused = resolve));
		const real = prDepsOf(gh);
		const deps: PrDeps = {
			...real,
			exec: async (command, args, options) => {
				if (command !== "git" || !gate || !args.includes("fetch")) return real.exec(command, args, options);
				if (aborted) late.push(args);
				return { code: 128, stdout: "", stderr: LOCKED };
			},
			// As the real pause: it returns early on the abort.
			pause: (_ms, signal) =>
				new Promise<void>((resolve) => {
					signal?.addEventListener("abort", () => ((aborted = true), resolve()), { once: true });
					paused();
				}),
		};
		const { id } = await begin({}, "app.js", deps);
		await atMerge(id);
		gate = true;
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		await pausing;

		const closing = runner!;
		runner = undefined;
		await closing.close();
		assert.ok(aborted, "the pause saw the abort");
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.deepEqual(late, [], "no git fetch after the abort");
		assert.deepEqual(closing.reports.map((report) => report.kind), [], "closing mid-pause is not a fault");
		assert.equal(gh.merges().length, 0);
	});

	it("an approval that does not come in 24 h stops with `merge approval expired`; resume asks again with a new key", async () => {
		const { id } = await begin({});
		await atMerge(id);
		clock.advance(24 * 60 * 60 * 1000 + 1000);
		const stopped = await atStop(id);
		assert.equal(stopped.reason, "merge approval expired");
		assert.equal(gh.merges().length, 0);
		assert.equal(gh.comments.length, 2, "the merge-ready comment, then the needs-you one");
		assert.match(gh.comments[1].body, /^Needs you: merge approval expired/);
		assert.equal((await resumeLoop(runner!, ws.docPath)).result, "delivered");
		assert.equal((await atMerge(id)).mergeKey, "merge-2");
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		assert.equal((await outcomeOf(id)).result.status, "merged");
		assert.equal(gh.merges().length, 1);
	});

	it("`merge` before the PR loop waits for it is refused with where it is", async () => {
		gh.checks = () => [PENDING];
		const { id } = await begin({});
		await asleepAt(id, "wait-ci");
		const early = await mergeLoop(runner!, ws.docPath);
		assert.equal(early.code, 1);
		assert.match(early.text, /not waiting for a merge approval: the PR loop is at wait-ci/);
		assert.equal(gh.merges().length, 0);
	});
});

describe("an existing PR, and nothing to open (A7)", () => {
	it("a PR already open for the branch is used: no `gh pr create`", async () => {
		gh.prs.push({ number: 7, title: "mine", body: "", base: "main", head: FEATURE_BRANCH, state: "OPEN", isDraft: false });
		const { id } = await begin({});
		const parked = await atMerge(id);
		assert.equal(parked.url, "https://github.com/acme/repo/pull/7");
		assert.equal(gh.creates().length, 0);
		assert.equal(gh.comments[0].number, 7);
		assert.equal((await mergeLoop(runner!, ws.docPath)).result, "delivered");
		assert.equal((await outcomeOf(id)).result.number, 7);
		assert.deepEqual(gh.merges().map((args) => args.slice(0, 5)), [["pr", "merge", "7", "--merge", "--match-head-commit"]]);
	});

	it("a branch with no commits ahead of the base stops with needs-you, no PR comment (there is no PR), and a Log line", async () => {
		writeFileSync(ws.docPath, docText(["- T1 [S1] inline: done already deps: none done: `true` — done abc1234 (true passed)"]));
		runner = await openFixtureRunner(ws, makeWorker({}), { clock, prDeps: prDepsOf(gh) });
		const id = await runner.start(ws.docPath, { pr: true });
		const stopped = await until(async () => ((pr) => (pr?.phase === "needs-you" && pr.asleep ? pr : undefined))(await prOf(id)), "needs-you");
		assert.equal(stopped.reason, `${FEATURE_BRANCH} has no commits ahead of main: there is nothing to open a PR for`);
		assert.equal(gh.creates().length, 0);
		assert.equal(gh.comments.length, 0);
		assert.ok(logLines().some((line) => /PR loop needs you \(1\): feat\/runner-test has no commits ahead of main/.test(line)));
	});
});

describe("a final-check failure is fixed", () => {
	it("a failing full suite runs a fix ticket (done = the suite command) before anything is pushed", async () => {
		// The suite fails once (the first final check), then runs for real.
		let runs = 0;
		const prDeps: PrDeps = { ...prDepsOf(gh), suite: async (cwd, signal) => (++runs === 1 ? { exitCode: 1, tail: "FAIL: 1 failing (synthetic)" } : prDepsOf(gh).suite(cwd, signal)) };
		const { worker, id } = await begin({ "FIX-1": commitFile("healed.js") }, "app.js", prDeps);
		await asleepAt(id, "wait-ci");
		assert.deepEqual(worker.prompts.map((p) => p.ticketId), ["T1", "FIX-1", "VERIFY", "REVIEW"]);
		assert.match(worker.prompts[1].system, /The final check \(the full suite\) failed with exit 1:\nFAIL: 1 failing \(synthetic\)/);
		assert.match(worker.prompts[1].system, /done command: `true`/, "the suite command of the project");
		assert.equal(gh.pushes().length, 1, "one push, of the fixed head");
	});
});
