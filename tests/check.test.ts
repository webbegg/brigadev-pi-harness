// S13: lib/check.ts: command detection, count parsing, and result shaping for the `check` tool.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { configuredTestCommand, createOutputFile, detectTestCommand, evidenceOutcome, formatCounts, NO_PROGRESS_SAME_FAILURE, noProgressLine, parseCounts, resolveCommand, runCheck, runCommand, shapeResult, withFocus } from "../lib/check.ts";
import { evidenceFile, readEvidence, type EvidenceRecord, type RunRecord } from "../lib/evidence.ts";
import { repoDocsDir } from "../lib/repo-docs.ts";
import { resetRiskNotices } from "../lib/risk-map.ts";
import type { ExecFn } from "../lib/worktree-snapshot.ts";

const root = mkdtempSync(join(tmpdir(), "check-lib-"));
after(() => rmSync(root, { recursive: true, force: true }));

const project = (name: string, files: Record<string, string>): string => {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), content);
	return dir;
};

describe("detectTestCommand", () => {
	it("uses `npm test` when package.json has a test script", () => {
		assert.deepEqual(detectTestCommand(project("npm", { "package.json": JSON.stringify({ scripts: { test: "node --test" } }) })), { command: "npm test" });
	});

	it("ignores the npm init placeholder test script and a package.json without scripts", () => {
		const placeholder = { scripts: { test: 'echo "Error: no test specified" && exit 1' } };
		assert.ok("error" in detectTestCommand(project("npm-placeholder", { "package.json": JSON.stringify(placeholder) })));
		assert.ok("error" in detectTestCommand(project("npm-bare", { "package.json": "{}" })));
		assert.ok("error" in detectTestCommand(project("npm-broken", { "package.json": "{not json" })));
	});

	it("falls through to pytest, cargo, and go", () => {
		assert.deepEqual(detectTestCommand(project("py", { "pyproject.toml": "[project]\n" })), { command: "pytest -q" });
		assert.deepEqual(detectTestCommand(project("py-ini", { "pytest.ini": "[pytest]\n" })), { command: "pytest -q" });
		assert.deepEqual(detectTestCommand(project("rs", { "Cargo.toml": "[package]\n" })), { command: "cargo test" });
		assert.deepEqual(detectTestCommand(project("go", { "go.mod": "module x\n" })), { command: "go test ./..." });
	});

	it("prefers package.json over the other markers", () => {
		const dir = project("both", { "package.json": JSON.stringify({ scripts: { test: "x" } }), "Cargo.toml": "" });
		assert.deepEqual(detectTestCommand(dir), { command: "npm test" });
	});

	it("asks for `command` when nothing is detected", () => {
		const result = detectTestCommand(project("empty", {}));
		assert.ok("error" in result);
		assert.match(result.error, /`command`/);
	});
});

describe("configuredTestCommand", () => {
	it("reads check.test from the settings and ignores anything else", () => {
		assert.equal(configuredTestCommand({ check: { test: " make test " } }), "make test");
		assert.equal(configuredTestCommand({}), undefined);
		assert.equal(configuredTestCommand({ check: {} }), undefined);
		assert.equal(configuredTestCommand({ check: { test: 5 } }), undefined);
		assert.equal(configuredTestCommand({ check: { test: "  " } }), undefined);
		assert.equal(configuredTestCommand(undefined), undefined);
	});
});

describe("resolveCommand", () => {
	const dir = project("resolve", { "package.json": JSON.stringify({ scripts: { test: "x" } }) });

	it("prefers the given command, then the configured one, then detection", () => {
		assert.deepEqual(resolveCommand({ command: "pytest -x", cwd: dir, settings: { check: { test: "make test" } } }), { command: "pytest -x" });
		assert.deepEqual(resolveCommand({ cwd: dir, settings: { check: { test: "make test" } } }), { command: "make test" });
		assert.deepEqual(resolveCommand({ cwd: dir, settings: {} }), { command: "npm test" });
		assert.deepEqual(resolveCommand({ command: "  ", cwd: dir, settings: {} }), { command: "npm test" });
	});

	it("appends the focus after the command", () => {
		assert.deepEqual(resolveCommand({ cwd: dir, settings: {}, focus: "tests/a.test.ts" }), { command: "npm test tests/a.test.ts" });
	});

	it("passes the detection error through", () => {
		assert.ok("error" in resolveCommand({ cwd: project("resolve-empty", {}), settings: {} }));
	});
});

describe("withFocus", () => {
	it("appends plain paths as they are and quotes anything the shell would interpret", () => {
		assert.equal(withFocus("npm test", "tests/a.test.ts"), "npm test tests/a.test.ts");
		assert.equal(withFocus("npm test", "my tests/a b.ts"), "npm test 'my tests/a b.ts'");
		assert.equal(withFocus("npm test", "a;rm -rf x"), "npm test 'a;rm -rf x'");
		assert.equal(withFocus("npm test", "it's"), `npm test 'it'\\''s'`);
		assert.equal(withFocus("npm test", "  "), "npm test");
		assert.equal(withFocus("npm test", undefined), "npm test");
	});
});

describe("parseCounts", () => {
	it("reads node --test", () => {
		const out = "ℹ tests 7\nℹ suites 2\nℹ pass 5\nℹ fail 1\nℹ cancelled 0\nℹ skipped 1\nℹ todo 0\nℹ duration_ms 120.5";
		assert.deepEqual(parseCounts(out), { pass: 5, fail: 1, skipped: 1 });
	});

	it("reads jest and vitest", () => {
		assert.deepEqual(parseCounts("Test Suites: 1 failed, 2 passed, 3 total\nTests:       1 failed, 4 passed, 5 total\nSnapshots:   0 total"), { pass: 4, fail: 1 });
		assert.deepEqual(parseCounts(" Test Files  1 passed (1)\n      Tests  2 failed | 3 passed | 1 skipped (6)\n   Duration  1s"), { pass: 3, fail: 2, skipped: 1 });
	});

	it("reads pytest, with and without the banner", () => {
		assert.deepEqual(parseCounts("===== 1 failed, 4 passed, 2 skipped in 0.12s ====="), { pass: 4, fail: 1, skipped: 2 });
		assert.deepEqual(parseCounts("..F\n1 failed, 2 passed in 0.03s"), { pass: 2, fail: 1 });
		assert.deepEqual(parseCounts("12 passed in 1.00s"), { pass: 12, fail: 0 });
		assert.deepEqual(parseCounts("1 failed, 1 error in 0.1s"), { pass: 0, fail: 2 });
	});

	it("sums cargo test results across targets", () => {
		const out = "test result: ok. 3 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.00s\ntest result: FAILED. 2 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s";
		assert.deepEqual(parseCounts(out), { pass: 5, fail: 1, skipped: 1 });
	});

	it("counts go packages", () => {
		const out = "ok  \texample.com/a\t0.012s\nFAIL\texample.com/b\t0.003s\nok  \texample.com/c\t(cached)\nFAIL";
		assert.deepEqual(parseCounts(out), { pass: 2, fail: 1, unit: "packages" });
	});

	it("ignores colors and finds nothing in unrelated output", () => {
		assert.deepEqual(parseCounts("\u001b[32mℹ pass 2\u001b[0m\nℹ fail 0"), { pass: 2, fail: 0 });
		// Node 22 prints TAP when stdout is not a terminal (the check tool's pipe, CI).
		assert.deepEqual(parseCounts("1..7\n# tests 7\n# suites 2\n# pass 5\n# fail 1\n# cancelled 0\n# skipped 1\n# todo 0\n# duration_ms 120.5"), { pass: 5, fail: 1, skipped: 1 });
		assert.equal(parseCounts("hello\nworld"), undefined);
		assert.equal(parseCounts(""), undefined);
	});
});

describe("formatCounts", () => {
	it("lists passed, failed, and skipped", () => {
		assert.equal(formatCounts({ pass: 5, fail: 1, skipped: 2 }), "5 passed, 1 failed, 2 skipped");
		assert.equal(formatCounts({ pass: 5, fail: 0 }), "5 passed, 0 failed");
		assert.equal(formatCounts({ pass: 2, fail: 1, unit: "packages" }), "2 packages ok, 1 failed");
	});
});

describe("shapeResult", () => {
	const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");
	const base = { command: "npm test", exitCode: 0, durationMs: 1234, outputFile: "/tmp/x/output.log" };

	it("starts with PASS, the exit code, the duration, and the command", () => {
		const text = shapeResult({ ...base, output: "ℹ pass 3\nℹ fail 0" });
		assert.equal(text.split("\n")[0], "PASS exit=0 1.2s: npm test");
		assert.match(text, /3 passed, 0 failed/);
		assert.match(text, /full output: \/tmp\/x\/output\.log/);
	});

	it("shows only the counts on a pass whose counts were read", () => {
		const text = shapeResult({ ...base, output: `${lines(30)}\nℹ pass 3\nℹ fail 0` });
		assert.doesNotMatch(text, /line 30/);
	});

	it("shows at most the last 10 lines on a pass without counts", () => {
		const text = shapeResult({ ...base, output: lines(50) });
		assert.match(text, /line 50/);
		assert.match(text, /line 41/);
		assert.doesNotMatch(text, /line 40\b/);
	});

	it("shows the last 60 lines on a failure, with the counts", () => {
		const text = shapeResult({ ...base, exitCode: 1, output: `${lines(200)}\nℹ pass 3\nℹ fail 2` });
		assert.equal(text.split("\n")[0], "FAIL exit=1 1.2s: npm test");
		assert.match(text, /3 passed, 2 failed/);
		assert.match(text, /line 200/);
		assert.match(text, /line 143/);
		assert.doesNotMatch(text, /line 142\b/);
	});

	it("bounds long lines and the whole tail", () => {
		const text = shapeResult({ ...base, exitCode: 1, output: `${"x".repeat(5000)}\n`.repeat(100) });
		assert.ok(text.length < 10_000, `${text.length}`);
	});

	it("says what happened on a timeout, an abort, or a missing exit code", () => {
		assert.equal(shapeResult({ ...base, exitCode: undefined, timedOut: true, output: "" }).split("\n")[0], "FAIL exit=timeout 1.2s: npm test");
		assert.equal(shapeResult({ ...base, exitCode: undefined, aborted: true, output: "" }).split("\n")[0], "FAIL exit=aborted 1.2s: npm test");
		assert.equal(shapeResult({ ...base, exitCode: undefined, output: "" }).split("\n")[0], "FAIL exit=none 1.2s: npm test");
	});

	it("handles empty output", () => {
		assert.doesNotThrow(() => shapeResult({ ...base, output: "" }));
	});
});

describe("evidenceOutcome", () => {
	it("is the real exit code for a plain command", () => {
		assert.equal(evidenceOutcome("npm test", 0), "pass");
		assert.equal(evidenceOutcome("npm test", 2), "fail");
		assert.equal(evidenceOutcome("make verify", 0), "pass");
		assert.equal(evidenceOutcome("make verify && node --test", 1), "fail");
		assert.equal(evidenceOutcome("node --test | tail -20", 0), "pass");
	});

	it("is unknown without an exit code or when the code is not the runner's", () => {
		assert.equal(evidenceOutcome("npm test", undefined), "unknown");
		assert.equal(evidenceOutcome("npm test; echo done", 0), "unknown");
		assert.equal(evidenceOutcome("npm test || true", 0), "unknown");
		assert.equal(evidenceOutcome("npm test &", 0), "unknown");
		assert.equal(evidenceOutcome("npm test\necho done", 0), "unknown");
		assert.equal(evidenceOutcome("echo $(npm test)", 0), "unknown");
	});

	it("is the real exit code after a leading cd that stays inside the run's repository (a worktree under the session)", () => {
		const context = { cwd: "/r", topLevel: "/r/.worktrees/x" };
		assert.equal(evidenceOutcome("cd .worktrees/x && npm test", 1, context), "fail");
		assert.equal(evidenceOutcome("cd .worktrees/x && npm test", 0, context), "pass");
		assert.equal(evidenceOutcome("cd /elsewhere && npm test", 0, context), "unknown", "a cd out of the repository");
		assert.equal(evidenceOutcome("cd .worktrees/x && npm test", 0), "unknown", "without the context the cd cannot be judged");
	});

	it("is unknown for a run that lists tests or prints help instead of running them", () => {
		assert.equal(evidenceOutcome("npm test -- --help", 0), "unknown");
		assert.equal(evidenceOutcome("pytest --collect-only", 0), "unknown");
	});
});

describe("noProgressLine (ecc map 1 S2)", () => {
	const command = "npm test";
	let clock = 0;
	const rec = (srcTree: string | undefined, outcome: RunRecord["outcome"], failures?: string[], extra: Partial<RunRecord> = {}): RunRecord => ({
		v: 1,
		type: "run",
		ts: `2026-12-10T10:00:${String(clock++).padStart(2, "0")}.000Z`,
		branch: "feat/x",
		tree: srcTree,
		...(srcTree ? { srcTree } : {}),
		cwd: "/r",
		agent: "parent",
		command,
		kind: "test",
		outcome,
		tail: "",
		...(failures ? { failures } : {}),
		...extra,
	});
	const f1 = ["✖ a"];
	const f2 = ["✖ b"];
	/** The history as the log holds it after the append: the current record is the last one. */
	const line = (...records: RunRecord[]) => noProgressLine(records as EvidenceRecord[], records.at(-1)!);

	it("(a): an earlier run on the same source tree with the same outcome", () => {
		const earlier = rec("s1", "fail", f1);
		assert.equal(line(earlier, rec("s2", "pass"), rec("s1", "fail", f2)), `unchanged code, same result as ${earlier.ts}`);
		assert.equal(line(rec("s1", "fail", f1), rec("s1", "pass")), undefined, "another outcome");
		assert.equal(line(rec("s1", "pass", undefined, { command: "npm run lint" }), rec("s1", "pass")), undefined, "another command");
		assert.equal(line(rec("s1", "pass", undefined, { kind: "check" }), rec("s1", "pass")), undefined, "not a test run");
		assert.equal(line(rec("s1", "pass", undefined, { cwd: "/r/packages/a" }), rec("s1", "pass")), undefined, "another directory (review R3-002)");
	});

	it("the current record never matches itself", () => {
		assert.equal(line(rec("s1", "pass")), undefined);
		assert.equal(line(rec("s1", "fail", f1)), undefined);
	});

	it("a record without srcTree never matches, and a current one without it gets no line", () => {
		assert.equal(line(rec(undefined, "pass"), rec("s1", "pass")), undefined);
		assert.equal(line(rec("s1", "pass"), rec(undefined, "pass")), undefined);
		assert.equal(line(rec(undefined, "fail", f1), rec("s2", "fail", f1), rec("s3", "fail", f1)), undefined);
	});

	it("(b): three consecutive failures on three source trees with the same failures", () => {
		assert.equal(line(rec("s1", "fail", f1), rec("s2", "fail", f1), rec("s3", "fail", f1)), NO_PROGRESS_SAME_FAILURE);
		assert.equal(NO_PROGRESS_SAME_FAILURE, "same failure after 3 edits: rank hypotheses (`diagnosis.md` §3) or stop with Needs your decision");
		assert.equal(line(rec("s1", "fail", f1), rec("s2", "fail", f2), rec("s3", "fail", f1)), undefined, "two different failures with the same counts");
		assert.equal(line(rec("s2", "fail", f1), rec("s3", "fail", f1)), undefined, "only two");
	});

	it("(b): a pass in between resets the window, an unknown does not", () => {
		assert.equal(line(rec("s1", "fail", f1), rec("s2", "pass"), rec("s3", "fail", f1), rec("s4", "fail", f1)), undefined);
		assert.equal(line(rec("s1", "fail", f1), rec("s2", "unknown"), rec("s3", "fail", f1), rec("s4", "fail", f1)), NO_PROGRESS_SAME_FAILURE);
	});

	it("(b): silent when the records have no failures, and a failing record without them ends the window", () => {
		assert.equal(line(rec("s1", "fail"), rec("s2", "fail"), rec("s3", "fail")), undefined);
		assert.equal(line(rec("s0", "fail", f1), rec("s1", "fail"), rec("s2", "fail", f1), rec("s3", "fail", f1)), undefined);
	});

	it("(a) wins over (b)", () => {
		const first = rec("s1", "fail", f1);
		assert.equal(line(first, rec("s2", "fail", f1), rec("s1", "fail", f1)), `unchanged code, same result as ${first.ts}`);
		const a = rec("s1", "fail", f1);
		assert.equal(line(a, rec("s2", "fail", f1), rec("s3", "fail", f1), rec("s1", "fail", f1)), `unchanged code, same result as ${a.ts}`);
	});

	it("an unknown current run gets no line", () => {
		assert.equal(line(rec("s1", "unknown"), rec("s1", "unknown")), undefined);
	});
});

describe("runCheck risk notice (S5)", () => {
	const saved = process.env.BRIGADEV_HOME;
	const exec: ExecFn = async (command, args, options) => {
		try {
			return { stdout: execFileSync(command, args, { cwd: options.cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }), stderr: "", code: 0 };
		} catch (error: any) {
			return { stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? ""), code: error.status ?? 1 };
		}
	};
	let repo: string;
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	const write = (path: string) => {
		mkdirSync(join(repo, path, ".."), { recursive: true });
		writeFileSync(join(repo, path), `${Math.random()}\n`);
	};
	const run = (cwd = repo, execFn: ExecFn = exec) => runCheck({}, { cwd, exec: execFn, agent: "parent", settings: { check: { test: "node -e 0" } } });

	before(() => {
		process.env.BRIGADEV_HOME = join(root, "home");
		repo = join(root, "risk-repo");
		mkdirSync(repo, { recursive: true });
		git("init", "-q", "-b", "main");
		write("README.md");
		git("add", "-A");
		git("commit", "-q", "-m", "init");
		git("checkout", "-q", "-b", "feat/x");
		resetRiskNotices();
	});
	after(() => {
		if (saved === undefined) delete process.env.BRIGADEV_HOME;
		else process.env.BRIGADEV_HOME = saved;
	});

	it("appends one risk line on the first run, nothing while tier and categories stay, and a line when they change", async () => {
		const first = await run();
		assert.match(first.text, /^PASS exit=0 /);
		assert.equal(first.text.split("\n").at(-1), "risk T0 → tests only");
		const quiet = await run();
		assert.doesNotMatch(quiet.text, /^risk /m);
		// The same tree twice also adds the no-progress line (ecc map 1 S2); the shape is compared without it.
		const shape = (text: string) => text.split("\n").filter((line) => !line.startsWith("unchanged code, same result as ")).length;
		assert.equal(shape(quiet.text), shape(first.text) - 1, "the result is otherwise identical in shape");

		write("src/render.ts");
		assert.equal((await run()).text.split("\n").at(-1), "risk T1 → before PR: review R3, ≤2 revise rounds");
		write("src/render2.ts");
		assert.doesNotMatch((await run()).text, /^risk /m);
		write("src/guard.ts");
		assert.match((await run()).text.split("\n").at(-1) ?? "", /^risk T2 security\(src\/guard\.ts\) → before PR: brigadev-verify \+ R1,R3, ≤2 revise rounds$/);
		assert.equal(first.details?.recorded, quiet.details?.recorded);
	});

	it("adds nothing outside git or when git fails, and never throws", async () => {
		const plain = project("risk-plain", {});
		assert.doesNotMatch((await run(plain)).text, /^risk /m);
		const failing: ExecFn = async () => {
			throw new Error("boom");
		};
		resetRiskNotices();
		const result = await run(repo, failing);
		assert.match(result.text, /^PASS exit=0 /);
		assert.doesNotMatch(result.text, /^risk /m);
	});

	it("adds the no-progress line when the code did not change, and only then (ecc map 1 S2)", async () => {
		write("src/progress.ts");
		const fresh = await run();
		assert.doesNotMatch(fresh.text, /unchanged code/);
		const again = await run();
		const last = readEvidence(evidenceFile(repoDocsDir(repo), "feat/x")).at(-2) as RunRecord;
		assert.ok(again.text.split("\n").includes(`unchanged code, same result as ${last.ts}`), again.text);
	});

	it("(b) end to end: the third failing run of the same tests on a new source tree gets the line (ecc map 1 S2, review R3-001)", async () => {
		// The failing test lives outside the repository, so only the edits below change the source tree.
		const red = join(root, "red.test.mjs");
		writeFileSync(red, 'import { test } from "node:test";\ntest("same red", () => { throw new Error("no"); });\n');
		const settings = { check: { test: `node --test --test-reporter=tap ${red}` } };
		const lastRun = () => readEvidence(evidenceFile(repoDocsDir(repo), "feat/x")).at(-1) as RunRecord;
		for (let edit = 1; edit <= 3; edit++) {
			write(`src/red${edit}.ts`);
			const result = await runCheck({}, { cwd: repo, exec, agent: "parent", settings });
			assert.equal(lastRun().outcome, "fail");
			assert.deepEqual(lastRun().failures, ["not ok - same red"]);
			assert.equal(result.text.split("\n").includes(NO_PROGRESS_SAME_FAILURE), edit === 3, `edit ${edit}: ${result.text}`);
		}
	});

	it("runCommand says when the output cap cut the kept output (review R3-001)", async () => {
		const run = (bytes: number) => runCommand({ command: `node -e 'process.stdout.write("#".repeat(${bytes}))'`, cwd: repo, timeoutMs: 30_000, outputFile: createOutputFile() });
		assert.equal((await run(10)).truncated, false);
		const cut = await run(300 * 1024);
		assert.equal(cut.truncated, true);
		assert.equal(cut.output.length, 256 * 1024);
	});

	it("does not add the notice to a refusal", async () => {
		const result = await runCheck({ command: "git push" }, { cwd: repo, exec, agent: "parent", settings: {} });
		assert.equal(result.isError, true);
		assert.doesNotMatch(result.text, /^risk /m);
	});
});
