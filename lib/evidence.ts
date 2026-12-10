/**
 * Evidence log: every check run (tests, lint, typecheck, build) is recorded
 * with its exit code and output tail in `<repo docs>/evidence/<branch>.jsonl`,
 * keyed to the worktree content tree it ran on (lib/worktree-tree.ts).
 *
 * The PR gate (lib/pr-gate.ts) reads it: `gh pr create` on a branch that
 * commits source needs a passing full-suite run recorded for the committed
 * HEAD's tree, or its tree without doc paths (each run carries both). Commits
 * are never gated on it. `force` records are from the removed commit gate;
 * older logs still hold them.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { basename as executableName, blankHeredocs, segmentDirectories, tokenize, unwrap, type Segment } from "./command-classifier.ts";
import { canonicalPath, isInside } from "./paths.ts";

const MAX_COMMAND_CHARS = 500;
const TAIL_LINES = 20;
const TAIL_CHARS = 2000;

const TEST_TOOLS = new Set(["vitest", "jest", "mocha", "pytest", "rspec", "phpunit"]);
const CHECK_TOOLS = new Set(["tsc", "eslint"]);
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const TEST_SCRIPT = /^test(:.*)?$/;
const CHECK_SCRIPT = /^(lint|typecheck|check|build)(:.*)?$/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
// A segment starting with one of these can end the shell, replace it, or run other code before the test.
const CONTROL_WORDS = new Set(["exit", "return", "exec", "trap", "eval", "source", "."]);
const PIPEFAIL_SETTERS = new Set(["-o", "-eo", "-euo"]);
// Runner flags that exit 0 without running a test (help, version, listing, dry runs, config dumps), matched without any `=value`.
const NO_RUN_FLAGS = new Set([
	"--help", "-h", "-H", "-?", "--usage", "--version", "-V", "--v8-options", "--collect-only", "--co", "--listTests",
	"--list", "-list", "-help", "--dry-run", "--no-run", "--showConfig",
]);
// The only option a package manager may read before `--` and still vouch for a pass; any other (`-v`, `-w pkg`, `--color=-v`) might not run the script.
const PM_SILENT = new Set(["--silent", "-s"]);
// npm, pnpm, and yarn read their config from these variables (`npm_config_usage=true` prints usage and runs nothing).
const PM_CONFIG_ENV = /^(npm|pnpm|yarn)_config_/i;

export type CheckKind = "test" | "check";
export type CheckOutcome = "pass" | "fail" | "unknown";

export interface RunRecord {
	v: 1;
	type: "run";
	ts: string;
	branch: string | null;
	/** Worktree content tree the command ran on; undefined outside git, or when only docs changed during the run. */
	tree?: string;
	/** The same tree without doc paths: a run still vouches for a tree that differs from it only in docs. */
	srcTree?: string;
	/** Top level of the repository the run belongs to (a nested repository's, not the session's). */
	root?: string;
	cwd: string;
	/** "parent" or the subagent name. */
	agent: string;
	command: string;
	kind: CheckKind;
	exitCode?: number;
	outcome: CheckOutcome;
	tail: string;
	/** Why the outcome could not be trusted beyond the command itself (e.g. "tree changed during run"). */
	note?: string;
	/** The failing tests, normalized and sorted (at most 50); only when the output gave a complete list (`failingTests`). */
	failures?: string[];
}

/** A commit the user forced past the removed commit gate; only older logs hold these (the PR body still discloses them). */
export interface ForceRecord {
	v: 1;
	type: "force";
	ts: string;
	branch: string | null;
	tree?: string;
	/** How the user forced it: "dialog" or "command". */
	via: "dialog" | "command";
	command: string;
}

export type VerifyScope = "branch" | "recheck";
export type VerifyOutcome = "clean" | "blockers" | "unverified" | "failed";

/**
 * A finished brigadev-verify (S6). It records that a verifier ran, never that tests passed: the PR gate's test check
 * reads only `run` records, so a verify record cannot satisfy it. The verify budget (lib/delegation.ts) reads these.
 */
export interface VerifyRecord {
	v: 1;
	type: "verify";
	ts: string;
	branch: string | null;
	/** Worktree content tree the verify started on. */
	tree?: string;
	/** The same tree without doc paths: what the budget compares. */
	srcTree?: string;
	/** Top level of the repository the verify belongs to. */
	root?: string;
	runId?: string;
	scope: VerifyScope;
	/** Risk categories named in the launch reason. */
	categories: string[];
	/** Blocker ids as the parent reads them (`B1`, `B2`, ...). */
	blockers: string[];
	outcome: VerifyOutcome;
	/** A recheck: the blocker ids its reason named, the only ones it probed. */
	rechecked?: string[];
}

export type EvidenceRecord = RunRecord | ForceRecord | VerifyRecord;

/** Skips leading option words (`-y`, `--silent`). */
const skipFlags = (args: string[]): string[] => {
	let i = 0;
	while (i < args.length && args[i].startsWith("-")) i++;
	return args.slice(i);
};

/** Kind of a check run by a tool invoked directly (`vitest`, `cargo test`, `node --test`). */
function toolKind(argv: string[]): CheckKind | undefined {
	const name = executableName(argv[0] ?? "");
	const rest = argv.slice(1);
	if (TEST_TOOLS.has(name)) return "test";
	if (CHECK_TOOLS.has(name)) return "check";
	if ((name === "python" || name === "python3") && rest[0] === "-m" && rest[1] === "pytest") return "test";
	if (name === "node") {
		for (const word of rest) {
			if (!word.startsWith("-")) return undefined;
			if (word === "--test") return "test";
		}
		return undefined;
	}
	const sub = rest[0];
	switch (name) {
		case "cargo":
			return sub === "test" ? "test" : sub === "check" || sub === "build" || sub === "clippy" ? "check" : undefined;
		case "go":
			return sub === "test" ? "test" : sub === "vet" || sub === "build" ? "check" : undefined;
		case "make":
			return sub === "test" ? "test" : sub === "check" ? "check" : undefined;
		case "dotnet":
		case "mvn":
		case "gradle":
		case "gradlew":
			return sub === "test" ? "test" : undefined;
		default:
			return undefined;
	}
}

/** Kind of a check run through a package manager or a runner (`npm run test`, `pnpm exec vitest`, `npx jest`). */
function runnerKind(argv: string[]): CheckKind | undefined {
	const name = executableName(argv[0] ?? "");
	let rest = skipFlags(argv.slice(1));
	if (name === "npx" || name === "bunx") return toolKind(rest);
	if (!PACKAGE_MANAGERS.has(name)) return undefined;
	if (name === "pnpm" && rest[0] === "exec") return toolKind(skipFlags(rest.slice(1)));
	if (rest[0] === "run") rest = skipFlags(rest.slice(1));
	const script = rest[0];
	if (script === undefined) return undefined;
	if (TEST_SCRIPT.test(script)) return "test";
	if (CHECK_SCRIPT.test(script)) return "check";
	return name === "yarn" ? toolKind(rest) : undefined;
}

/** Kind of a segment whose command word is a check runner; a runner named only as an argument is not one. */
function segmentKind(argv: string[]): CheckKind | undefined {
	let i = 0;
	while (i < argv.length && (ASSIGNMENT.test(argv[i]) || argv[i] === "!")) i++;
	const command = argv.slice(i);
	return command.length === 0 ? undefined : (runnerKind(command) ?? toolKind(command));
}

const parse = (command: string): Segment[] => tokenize(blankHeredocs(command), { redirections: true });

/** The first segment that runs a test, else the first that runs another check. */
function firstCheck(segments: Segment[]): { kind: CheckKind; index: number } | undefined {
	let other: { kind: CheckKind; index: number } | undefined;
	for (let index = 0; index < segments.length; index++) {
		const kind = segmentKind(segments[index].argv);
		if (kind === "test") return { kind, index };
		if (kind && !other) other = { kind, index };
	}
	return other;
}

export function checkKind(command: string): CheckKind | undefined {
	return firstCheck(parse(command))?.kind;
}

/** Index of the first non-option word from `from` (words.length if none), or undefined at an option other than `-s`/`--silent`. */
function nextPositional(words: string[], from: number): number | undefined {
	let i = from;
	while (i < words.length && words[i].startsWith("-")) {
		if (!PM_SILENT.has(words[i])) return undefined;
		i++;
	}
	return i;
}

/** True when no word after the script (before `--`) is an option other than `-s`/`--silent`; a plain argument is no option, and every option that could take a value is already refused. */
const onlySilent = (words: string[]): boolean => words.every((word) => !word.startsWith("-") || PM_SILENT.has(word));

/** True when a no-run flag is among `words`; `-v` counts unless `verboseOk` (it means verbose for go test, pytest, cargo test). */
function hasNoRunFlag(words: string[], verboseOk: boolean): boolean {
	return words.some((word) => {
		if (!word.startsWith("-")) return false;
		const flag = word.split("=")[0];
		return NO_RUN_FLAGS.has(flag) || (flag === "-v" && !verboseOk);
	});
}

/** `-v` is verbose, not the version, for these runners. */
function verboseRunner(argv: string[]): boolean {
	const name = executableName(argv[0] ?? "");
	if (name === "pytest") return true;
	if ((name === "python" || name === "python3") && argv[1] === "-m" && argv[2] === "pytest") return true;
	return (name === "go" || name === "cargo") && argv[1] === "test";
}

/** A runner reached through `npx`, `pnpm exec`, or `yarn <tool>`: its own words, and the launcher's options before it, are checked. */
function toolMayRunNoTests(words: string[]): boolean {
	const tool = skipFlags(words);
	const launcher = words.slice(0, words.length - tool.length);
	return hasNoRunFlag(launcher, false) || hasNoRunFlag(tool, verboseRunner(tool));
}

/**
 * True when the check segment might print help, a version, or a listing and
 * exit 0 without running a test. A package-manager test run vouches for a
 * pass only with no option before `--` except `-s`/`--silent`; words after
 * `--` go to the script and are checked against the no-run flags.
 */
function mayRunNoTests(argv: string[]): boolean {
	let start = 0;
	while (start < argv.length && (ASSIGNMENT.test(argv[start]) || argv[start] === "!")) start++;
	const command = argv.slice(start);
	const name = executableName(command[0] ?? "");
	if (name === "npx" || name === "bunx") return toolMayRunNoTests(command.slice(1));
	if (!PACKAGE_MANAGERS.has(name)) return hasNoRunFlag(command, verboseRunner(command));

	const dash = command.indexOf("--");
	const before = command.slice(1, dash === -1 ? undefined : dash);
	const after = dash === -1 ? [] : command.slice(dash + 1);
	let at = nextPositional(before, 0);
	if (at === undefined || at >= before.length) return true;
	if (name === "pnpm" && before[at] === "exec") return toolMayRunNoTests([...before.slice(at + 1), ...after]);
	if (before[at] === "run") at = nextPositional(before, at + 1);
	if (at === undefined || at >= before.length) return true;
	const script = before[at];
	if (TEST_SCRIPT.test(script) || CHECK_SCRIPT.test(script)) {
		return !onlySilent(before.slice(at + 1)) || hasNoRunFlag(after, false);
	}
	return toolMayRunNoTests([...before.slice(at), ...after]);
}

/** Directory the first check of `command` starts in: the session's `cwd` moved by the `cd <dir> &&` before it (`cwd` when that cannot be known). */
export function checkDirectory(command: string, cwd: string, home?: string): string {
	const segments = parse(command);
	const found = firstCheck(segments);
	return (found && segmentDirectories(segments, cwd, home)[found.index]) ?? cwd;
}

/** Where the command runs, so a `cd` before the check can be judged. */
export interface CheckContext {
	/** The session's working directory. */
	cwd?: string;
	/** Top level of the git work tree the evidence is keyed to. */
	topLevel?: string;
	/** Home directory for `~` (default: the user's). */
	home?: string;
}

function isPipefailSetter(argv: string[] | undefined): boolean {
	return !!argv && argv.length === 3 && argv[0] === "set" && PIPEFAIL_SETTERS.has(argv[1]) && argv[2] === "pipefail";
}

/** Directory after `cd`/`pushd` from `dir`, or undefined when it cannot be known to be inside `top`. */
function cdTarget(argv: string[], dir: string, top: string, home: string): string | undefined {
	if (executableName(argv[0]) === "popd") return undefined;
	const args = argv.slice(1).filter((word) => word === "-" || !word.startsWith("-"));
	if (args.length > 1 || args[0] === "-") return undefined;
	const raw = args[0] ?? "~";
	if (/[$`*?[{]/.test(raw) || (raw.startsWith("~") && raw !== "~" && !raw.startsWith("~/"))) return undefined;
	const expanded = raw === "~" ? home : raw.startsWith("~/") ? join(home, raw.slice(2)) : raw;
	const target = canonicalPath(resolve(dir, expanded));
	return isInside(top, target) ? target : undefined;
}

/**
 * "pass" or "fail" only when the shell's exit code is the check's. That holds
 * for a plain `&&` chain whose segment is the runner itself: a `;`, `||`, `&`,
 * newline, `!`, comment, subshell, substitution, or a pipe after the check
 * hands the code to something else, and so does an `exit`, `exec`, `eval`, or
 * `source` before it. The one exception is a leading `set -o pipefail;`, which
 * lets a pipe follow the check. A `cd` before the check must stay inside the
 * git top level. Anything else is "unknown".
 */
export function checkOutcome(command: string, exitCode: number | undefined, context: CheckContext = {}): CheckOutcome {
	if (exitCode === undefined) return "unknown";
	const text = blankHeredocs(command);
	if (text.includes("`") || text.includes("$(")) return "unknown";
	// The tokenizer drops a separator that ends the command: `npm test &` runs in the background.
	const end = text.trimEnd();
	if (end.endsWith(";") || (end.endsWith("&") && !end.endsWith("&&"))) return "unknown";
	const segments = tokenize(text, { redirections: true });
	const found = firstCheck(segments);
	if (!found) return "unknown";
	if (mayRunNoTests(segments[found.index].argv)) return "unknown";
	// npm config can come from the environment (`npm_config_usage=true`), set on the segment or by an earlier one.
	for (let i = 0; i <= found.index; i++) {
		const { argv } = segments[i];
		let leading = 0;
		while (leading < argv.length && (ASSIGNMENT.test(argv[leading]) || argv[leading] === "!")) leading++;
		// Earlier segments: any word (`export npm_config_x=1`, `npm_config_x=1 true`); the check itself: only its leading assignments.
		if (argv.slice(0, i === found.index ? leading : argv.length).some((word) => PM_CONFIG_ENV.test(word))) return "unknown";
	}

	const pipefail = isPipefailSetter(segments[0]?.argv) && (segments[1]?.before === ";" || segments[1]?.before === "&&");
	for (let i = 0; i < segments.length; i++) {
		const { argv, before } = segments[i];
		const allowed = (i === 0 && before === "") || before === "&&" || (before === ";" && pipefail && i === 1) || (before === "|" && (i <= found.index || pipefail));
		if (!allowed || argv[0] === "!" || argv.some((word) => word.startsWith("#"))) return "unknown";
		// Only the leading setter counts: a later `set` (`set +o pipefail`, `set +e`) can take back what it granted.
		if (i > 0 && executableName(unwrap(argv).argv[0] ?? "") === "set") return "unknown";
	}

	let dir = context.cwd ? canonicalPath(context.cwd) : undefined;
	const top = context.topLevel ? canonicalPath(context.topLevel) : undefined;
	for (let i = 0; i < found.index; i++) {
		const { argv: rest } = unwrap(segments[i].argv);
		const words = [...segments[i].argv.slice(0, segments[i].argv.length - rest.length), ...rest.slice(0, 1)];
		if (words.some((word) => CONTROL_WORDS.has(executableName(word)))) return "unknown";
		const name = executableName(rest[0] ?? "");
		if (name === "cd" || name === "pushd" || name === "popd") {
			dir = dir && top ? cdTarget(rest, dir, top, context.home ?? homedir()) : undefined;
			if (!dir) return "unknown";
		}
	}
	// Under pipefail a consumer that closes early (`| head`) kills the runner with SIGPIPE: 141 says nothing about the tests.
	if (exitCode === 141 && pipefail && segments.some((segment) => segment.before === "|")) return "unknown";
	return exitCode === 0 ? "pass" : "fail";
}

/**
 * The command with `set -o pipefail; ` in front when that is all a piped test
 * run lacked for its exit code to be the runner's (`node --test | tail -20`);
 * undefined when nothing is needed or it would not help (not a test, already
 * trusted, or untrusted for another reason). Applied before the command runs.
 */
export function pipefailCommand(command: string, context: CheckContext = {}): string | undefined {
	if (checkKind(command) !== "test" || checkOutcome(command, 0, context) !== "unknown") return undefined;
	const prefixed = `set -o pipefail; ${command}`;
	return checkOutcome(prefixed, 0, context) === "pass" ? prefixed : undefined;
}

export function outputTail(output: string, lines = TAIL_LINES): string {
	const tail = output.trimEnd().split("\n").slice(-lines).join("\n");
	return tail.length > TAIL_CHARS ? tail.slice(-TAIL_CHARS) : tail;
}

const MAX_FAILURES = 50;
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
const SPEC_SUMMARY = "✖ failing tests:";
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const TEMP_PATH = new RegExp(`(?:/private)?(?:/tmp/|/var/folders/|${escapeRegExp(tmpdir().replace(/\/$/, ""))}/)\\S*`, "g");

/** One failing-test line without what changes between runs of the same failure: numbers, durations, times, positions, temp paths. */
function normalizeFailure(line: string): string {
	return line
		.trim()
		.replace(/^not ok \d+ - /, "not ok - ")
		.replace(/^(✖ .*?) \([\d.]+m?s\)$/, "$1")
		.replace(TEMP_PATH, "<tmp>")
		.replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<time>")
		.replace(/:\d+:\d+\b/g, ":<pos>")
		.replace(/\bduration_ms \d+(?:\.\d+)?/g, "duration_ms <duration>")
		.replace(/\b\d+(?:\.\d+)?m?s\b/g, "<duration>");
}

/**
 * The failing tests a `node --test` output names, from either reporter (ecc map 1 S2), normalized, deduplicated, sorted, at most 50:
 * the spec reporter's `✖ <name>` lines under its closing `✖ failing tests:` summary (complete whenever the heading is in `output`,
 * since the summary ends the output), else the TAP reporter's `not ok` lines, which are inline and so complete only when
 * `outputComplete` says nothing was cut. Undefined when there is no complete list (or nothing failed).
 */
export function failingTests(output: string, outputComplete?: boolean): string[] | undefined {
	const lines = output.replace(ANSI, "").split("\n");
	const heading = lines.findLastIndex((line) => line.trim() === SPEC_SUMMARY);
	let found: string[];
	if (heading >= 0) found = lines.slice(heading + 1).filter((line) => line.startsWith("✖ "));
	else if (outputComplete) found = lines.filter((line) => /^\s*not ok \d+ - /.test(line));
	else return undefined;
	const list = [...new Set(found.map(normalizeFailure))].sort().slice(0, MAX_FAILURES);
	return list.length > 0 ? list : undefined;
}

export function buildRunRecord(raw: { ts: string; branch: string | null; tree?: string; srcTree?: string; cwd: string; agent: string; command: string; exitCode?: number; output: string; topLevel?: string; note?: string; outputComplete?: boolean }): RunRecord {
	const input = raw;
	const record: RunRecord = {
		v: 1,
		type: "run",
		ts: input.ts,
		branch: input.branch,
		tree: input.tree,
		cwd: input.cwd,
		agent: input.agent,
		command: input.command.slice(0, MAX_COMMAND_CHARS),
		kind: checkKind(input.command) ?? "check",
		exitCode: input.exitCode,
		outcome: input.note ? "unknown" : checkOutcome(input.command, input.exitCode, { cwd: input.cwd, topLevel: input.topLevel }),
		tail: outputTail(input.output),
	};
	if (input.note) record.note = input.note;
	if (input.srcTree) record.srcTree = input.srcTree;
	if (input.topLevel) record.root = input.topLevel;
	const failures = failingTests(input.output, input.outputComplete);
	if (failures) record.failures = failures;
	return record;
}

/**
 * The tree a run may be keyed to. A run counts for a tree only if that tree
 * was the same before and after it: an edit made while it ran (a parallel tool
 * call, `test && edit`) must not be vouched for. Without the tree before the
 * run, or when it changed, the run is recorded without a tree and as unknown.
 * No tree after the run means no git: nothing is recorded. A change in docs
 * only (the source trees, when given, are equal) leaves the run valid for its
 * source tree.
 */
export function settleRunTree(before: string | undefined, after: string | undefined, sourceBefore?: string, sourceAfter?: string): { record: false } | { record: true; tree: string | undefined; srcTree?: string; note?: string } {
	if (after === undefined) return { record: false };
	if (before === undefined) return { record: true, tree: undefined, note: "tree before the run is unknown" };
	const srcTree = sourceBefore !== undefined && sourceBefore === sourceAfter ? sourceAfter : undefined;
	if (before !== after) return srcTree ? { record: true, tree: undefined, srcTree } : { record: true, tree: undefined, note: "tree changed during run" };
	return srcTree ? { record: true, tree: after, srcTree } : { record: true, tree: after };
}

const UNMET_VERDICTS = new Set(["unmet", "not implemented"]);
const MET_VERDICTS = new Set(["met", "out of scope"]);

const verdictOf = (entry: unknown): string | undefined => {
	const verdict = asObject(entry)?.verdict;
	return typeof verdict === "string" ? verdict.trim().toLowerCase() : undefined;
};

/**
 * Blocker ids and outcome of a verify result. Blocker entries (`B1`, ...) or unmet verdicts (listed by spec id when there is no
 * blocker entry) beat everything else. `clean` needs a complete result: a non-empty `verdicts` array that is all met or out of
 * scope (case-insensitive), a `blockers` array that is empty, and nothing unverified; anything else, unreadable payloads
 * included, is unverified, never clean.
 */
function verifyFindings(result: { failed: boolean; structured?: unknown }): { blockers: string[]; outcome: VerifyOutcome } {
	if (result.failed) return { blockers: [], outcome: "failed" };
	const payload = asObject(result.structured);
	if (!payload) return { blockers: [], outcome: "unverified" };
	const verdicts = Array.isArray(payload.verdicts) ? payload.verdicts : undefined;
	const entries = Array.isArray(payload.blockers) ? payload.blockers : undefined;
	const blockers = (entries ?? []).map((_, i) => `B${i + 1}`);
	if (blockers.length === 0 && verdicts) {
		const unmet = verdicts.flatMap((entry, i) => {
			const verdict = verdictOf(entry);
			if (verdict === undefined || !UNMET_VERDICTS.has(verdict)) return [];
			const spec = asObject(entry)?.spec;
			return [typeof spec === "string" && spec.trim() ? spec.trim() : `verdict ${i + 1}`];
		});
		if (unmet.length > 0) return { blockers: unmet, outcome: "blockers" };
	}
	if (blockers.length > 0) return { blockers, outcome: "blockers" };
	const complete = verdicts !== undefined && verdicts.length > 0 && verdicts.every((entry) => MET_VERDICTS.has(verdictOf(entry) ?? "")) && entries !== undefined;
	const unverifiedClear = payload.unverified === undefined || (Array.isArray(payload.unverified) && payload.unverified.length === 0);
	return { blockers: [], outcome: complete && unverifiedClear ? "clean" : "unverified" };
}

export function buildVerifyRecord(input: { ts: string; branch: string | null; tree?: string; srcTree?: string; root?: string; runId?: string; scope: VerifyScope; categories: readonly string[]; rechecked?: readonly string[]; result: { failed: boolean; structured?: unknown } }): VerifyRecord {
	const { blockers, outcome } = verifyFindings(input.result);
	const record: VerifyRecord = { v: 1, type: "verify", ts: input.ts, branch: input.branch, scope: input.scope, categories: [...input.categories], blockers, outcome };
	if (input.tree) record.tree = input.tree;
	if (input.srcTree) record.srcTree = input.srcTree;
	if (input.root) record.root = input.root;
	if (input.runId) record.runId = input.runId;
	if (input.scope === "recheck" && input.rechecked?.length) record.rechecked = [...input.rechecked];
	return record;
}

export function branchSlug(branch: string | null): string {
	return branch ? branch.replace(/[^A-Za-z0-9._-]+/g, "-") : "detached";
}

export function evidenceFile(docsDir: string, branch: string | null): string {
	return join(docsDir, "evidence", `${branchSlug(branch)}.jsonl`);
}

/** One JSON line per record; appends from several processes stay whole lines. */
export function appendEvidence(file: string, record: EvidenceRecord): void {
	mkdirSync(dirname(file), { recursive: true });
	appendFileSync(file, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
}

export function readEvidence(file: string): EvidenceRecord[] {
	if (!existsSync(file)) return [];
	const records: EvidenceRecord[] = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line);
			if (parsed?.v === 1 && (parsed.type === "run" || parsed.type === "force" || parsed.type === "verify")) records.push(parsed);
		} catch {
			// A torn or hand-edited line must not hide the rest of the log.
		}
	}
	return records;
}

/** Fields of a tool_result event the recorder reads; anything else about the event is ignored. */
export interface ToolResultLike {
	toolName?: unknown;
	input?: unknown;
	content?: unknown;
	structuredContent?: unknown;
}

const asObject = (value: unknown): Record<string, unknown> | undefined => (value && typeof value === "object" ? (value as Record<string, unknown>) : undefined);

function textOf(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => asObject(part))
		.filter((part) => part?.type === "text" && typeof part.text === "string")
		.map((part) => part?.text as string)
		.join("\n");
}

/**
 * Run record for a finished bash tool call, or undefined when it is not a
 * check command or there is no worktree tree to key it to (no git: nothing is
 * written, so scratch copies never create docs folders). Never throws.
 */
export function runRecordFromResult(event: ToolResultLike | undefined, context: { ts: string; branch: string | null; tree: string | undefined; srcTree?: string; cwd: string; agent: string; topLevel?: string; note?: string }): RunRecord | undefined {
	try {
		// A note stands in for the tree when it could not be trusted; with neither there is no git to key the run to.
		if (!event || event.toolName !== "bash" || (context.tree === undefined && context.srcTree === undefined && !context.note)) return undefined;
		const written = asObject(event.input)?.command;
		const command = typeof written === "string" ? written : undefined;
		if (command === undefined || checkKind(command) === undefined) return undefined;
		const structured = asObject(event.structuredContent);
		const exitCode = typeof structured?.exit_code === "number" ? structured.exit_code : undefined;
		const output = typeof structured?.output === "string" ? structured.output : textOf(event.content);
		return buildRunRecord({ ...context, command, exitCode, output });
	} catch {
		return undefined;
	}
}
