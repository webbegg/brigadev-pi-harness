// `brigadev.pr-loop` (S2b, S3, S4): the last phase of the ticket loop, as a child task of it.
//
//   start → check (the full suite, evidence as the runner) → verify → review (T1/T2: read-only conversations, plan-first S9) → push → open → wait-ci ⇄ poll
//         → ready (one comment) → merge (parked on `brigadev.merge`) → done (merged)
//   verify or review blockers → a revise round (fix) while `review.maxRounds` allows, else a stop; code keeps the ledger in `<repo docs>/reviews/`
//   the base moved since the final check and the pushed commit does not contain it → sync (merge the base in) → check → … → ready (a new approval)
//   a failure (suite, verify or review blockers, CI) → fix (a `brigadev.ticket` child with a synthetic ticket FIX-n) → verify | review | push
//   any stop (3 fix attempts used, a refusal, an expiry) → stop (one PR comment, one Log line) → resume (parked on `brigadev.resume`) → the phase that stopped
//
// Every git and GitHub action is deterministic code here, through the injectable `PrDeps`, never a worker tool: the worker's guard keeps blocking push, PR and
// merge. Each phase is safe to rerun after a crash: the suite and the reads are repeatable, a push first asks the remote whether it already has the commit, a PR
// is looked up before it is created (a crash between `gh pr create` and the checkpoint finds it again), a comment is memoized before it is posted (at most once),
// the fix budget is charged in the commit that creates the fix ticket, and a merge re-reads the PR first (a merged PR is never merged twice).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { configure, defineTask, SubmissionSettled } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, ModelRef, RunningTask, TaskId, TaskRuntime, ToolRegistration, Tx } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { resolveCommand } from "../../lib/check.ts";
import { readBranchFacts } from "../../lib/commit-branch.ts";
import { lookupPr, summarizeChecks, type ChecksSummary, type PrExec } from "../../lib/pr-info.ts";
import { branchRisk, reviewRounds, riskMapFor, type BranchRisk } from "../../lib/risk-map.ts";
import { readSettings, type BrigadevSettings } from "../../lib/runtime.ts";
import type { ExecFn } from "../../lib/worktree-snapshot.ts";
import { worktreeTree } from "../../lib/worktree-tree.ts";
import { appendLogLine, parseTicketList, writeFileAtomic } from "../../lib/ticket-list.ts";
import { traceabilitySection, type TraceFix } from "../../lib/traceability.ts";
import { runContainedCheck } from "./check-run.ts";
import { defaultContainedEnv } from "./contain.ts";
import { approves, type AnsweredDecision } from "./decision.ts";
import { capMessage, CostMeter, maxTurnsOf, reached, track } from "./cost.ts";
import { asExec as execFnOf, nodeExec } from "./exec.ts";
import { compareIntegrity, integrityReason, takeIntegrity, type Integrity } from "./integrity.ts";
import { redact } from "./redact.ts";
import { doneTimeoutMs } from "./shell.ts";
import { ANSWER, answerCommand, CI_DEADLINE_MS, DECISION_DEADLINE_MS, decisionKey, MERGE, MERGE_DEADLINE_MS, mergeCommand, mergeKey, RESUME, resumeKey } from "./signals.ts";
import { tailOf } from "./tail.ts";
import type { OpenDecision, ShellContext, TicketInput, TicketResult, TicketTask } from "./tasks.ts";
import {
	appendLines,
	createReviewTool,
	FindingsDoc,
	findingsOf,
	findingsSpec,
	isBlocker,
	ledgerLine,
	lensesFor,
	loadReviewer,
	newLedger,
	REVIEW_ROLE,
	reviewInput,
	reviewInstructions,
	reviewSection,
	writeLedger,
	type Ledger,
	type Reviewer,
} from "./review.ts";
import { blockerSpecs, blockersSpec, createVerdictTool, loadVerifier, RoleDoc, VerdictDoc, verdictOf, VERIFY_ROLE, verifyInput, verifyInstructions, type Blocker, type Verifier } from "./verify.ts";

export const PR_TASK = "brigadev.pr-loop";
/** How often CI is read (S2b, Q4): a constant tests override through the Harness clock. */
export const POLL_MS = 60_000;
/** Fix attempts per PR loop, shared by the final check, verify, and CI; `resume` starts the count again. */
export const MAX_FIX_ATTEMPTS = 3;
/** What `gh pr view` is asked for on every CI read and at the merge gate. */
export const LIVE_FIELDS = "headRefOid,statusCheckRollup,state,isDraft";

// ---------------------------------------------------------------------------------------------------------------------
// Injectable effects

export interface SuiteResult {
	/** The suite's exit code; null when it was killed. */
	exitCode: number | null;
	/** The compact result with the failing tail. */
	tail: string;
	/** Set instead when no test command resolves or the run could not start. */
	error?: string;
}

/** What the suite runs with: the pinned settings, the contained environment (it is the agent's code), and the longest it may take. */
export interface SuiteRun {
	settings: BrigadevSettings;
	shellEnv: NodeJS.ProcessEnv;
	timeoutMs: number;
}

/**
 * Everything the PR loop does outside storage and the worker conversations; tests pass their own `exec` (a fake `gh`, a real git against a local remote).
 * `exec` runs with the runner's real environment (push, ls-remote, gh): nothing the agent wrote runs through it.
 */
export interface PrDeps {
	/** Run `git` or `gh` in `cwd`. */
	exec: PrExec;
	/** The full suite in `cwd`, its run recorded as evidence for the runner. It is the agent's code: it runs with `run.shellEnv`. */
	suite(cwd: string, signal?: AbortSignal, run?: SuiteRun): Promise<SuiteResult>;
	/** Wait `ms` between tries of a base fetch that lost a ref lock, returning early on `signal`'s abort (tests record it instead). */
	pause?(ms: number, signal?: AbortSignal): Promise<void>;
}

export const defaultPrDeps: PrDeps = {
	exec: nodeExec as unknown as PrExec,
	pause: (ms, signal) => sleep(ms, undefined, { signal }).catch(() => undefined),
	async suite(cwd, signal, run) {
		const timeoutMs = run?.timeoutMs ?? doneTimeoutMs(undefined);
		const result = await runContainedCheck(
			{ timeoutSeconds: timeoutMs / 1000 },
			{ cwd, exec: nodeExec, signal, agent: "runner", settings: run?.settings ?? readSettings(), shellEnv: run?.shellEnv ?? defaultContainedEnv(), maxTimeoutMs: timeoutMs },
		);
		if (!result.details) return { exitCode: null, tail: "", error: result.text };
		return { exitCode: result.details.exitCode ?? null, tail: tailOf(result.text) };
	},
};

export interface PrOptions {
	/** The brigadev settings, pinned when the runner opened (default: read once when the task is created). */
	settings?: BrigadevSettings;
	/** The contained environment and the timeout of the agent's commands. */
	shell?: ShellContext;
	deps?: PrDeps;
	/** The verify conversation's prompt (default: assets/agents/brigadev-verify.md). */
	verifier?: Verifier;
	/** The terminating verdict tool the verify conversation gets (default: a fresh one; the Harness registry must hold the same tool name). */
	verdictTool?: ToolRegistration;
	/** The review conversation's prompt (default: assets/agents/review-4r.md). */
	reviewer?: Reviewer;
	/** The terminating findings tool the review conversation gets (default: a fresh one; the registry must hold the same tool name). */
	reviewTool?: ToolRegistration;
	/** Reads the loop's spend for the cost cap (default: a fresh one). */
	meter?: CostMeter;
}

// ---------------------------------------------------------------------------------------------------------------------
// State

/** `loop`: the ticket loop task this PR loop belongs to, whose cost cap its verify and fix tickets count against (absent: no cap). */
/** `allowed` and `locked`: the plan policy its fix tickets run under (plan-first S10), from the ticket loop. */
export type PrInput = { docPath: string; cwd: string; model: ModelRef; loop?: string; allowed?: string[]; locked?: string[] };

/** The terminal result: the PR is merged (by the runner, or already by someone). */
export type PrResult = { status: "merged"; number: number; url: string; sha: string };

type Origin = "check" | "verify" | "review" | "ci";

/** What every phase carries. Optional fields are left out, never `undefined`: a checkpoint is JSON. */
export type PrCarry = {
	branch: string;
	/** The commit the branch was last pushed at (CI results for another head are ignored). */
	sha: string;
	/** The base branch's commit (`origin/<default branch>`, fetched) when the final check ran: the merge gate compares it with the base at merge time. */
	base?: string;
	pr?: { number: number; url: string };
	/** Fix attempts used since the start or the last `resume`. */
	budget: number;
	/** Fix tickets created so far: the next is `FIX-<fixSeq + 1>`. */
	fixSeq: number;
	verifyRound: number;
	/** Review conversations so far (absent in a loop from before plan-first S9: 0). */
	reviewRound?: number;
	/** Revise rounds used (a fix of verify or review blockers) since the start or the last `resume`; `review.maxRounds` bounds them. */
	revisions?: number;
	/** The verify and review rounds, as the ledger file and the PR body show them. */
	ledger?: Ledger;
	/** Merge approvals awaited so far: the key of the current one is `merge-<mergeRound>`. */
	mergeRound: number;
	/** CI waits started: each has its own 24 h deadline. */
	waits: number;
	/** Stops so far: the resume key of the current one is `resume-<stops>`. */
	stops: number;
	/** The fix ticket's open decision, if it asked one. */
	decision?: OpenDecision;
	rounds: Record<string, number>;
	answers: Record<string, AnsweredDecision>;
	/** The last PR comment that could not be posted (redacted), shown by `status`; cleared by the next one that is. */
	warn?: string;
	/** The fix tickets that finished, with the specs they were linked to: the PR body's traceability matrix (plan-first S10). */
	traced?: TraceFix[];
};

type PlainPhase = "check" | "verify" | "review" | "push" | "open" | "wait-ci" | "ready";
type Plain = { phase: PlainPhase } & PrCarry;
type Sync = { phase: "sync"; target: string } & PrCarry;
/** Where `resume` continues after a stop: a plain phase, or the sync with the base it was merging (a conflict is tried again, not run past). */
type Next = Plain | Sync;
/** A fix's origin and failure; for verify or review blockers also the spec items they name (the ticket's linked specs) and one line per blocker (the ledger's). */
type FixInfo = { origin: Origin; failure: string; specs?: string[]; blockers?: string[] };
const fixInfoOf = (state: FixInfo): FixInfo => ({ origin: state.origin, failure: state.failure, ...(state.specs ? { specs: state.specs } : {}), ...(state.blockers ? { blockers: state.blockers } : {}) });

export type PrState =
	| ({ phase: "start" } & PrCarry)
	| Plain
	| ({ phase: "verdict"; round: number; key: string; conversationId: ConversationId } & PrCarry)
	| ({ phase: "reviewed"; round: number; key: string; conversationId: ConversationId } & PrCarry)
	| ({ phase: "fix"; ticketId?: string; answered?: AnsweredDecision } & FixInfo & PrCarry)
	| ({ phase: "fixed"; ticketId: string; childId: TaskId<TicketResult> } & FixInfo & PrCarry)
	| ({ phase: "answer"; ticketId: string; decision: OpenDecision } & FixInfo & PrCarry)
	| ({ phase: "poll" } & PrCarry)
	| ({ phase: "nap" } & PrCarry)
	| ({ phase: "merge"; key: string } & PrCarry)
	| Sync
	| ({ phase: "stop"; reason: string; next: Next; cost?: true } & PrCarry)
	| ({ phase: "resume"; reason: string; key: string; next: Next; cost?: true } & PrCarry);

const CARRY_KEYS = ["branch", "sha", "base", "pr", "budget", "fixSeq", "verifyRound", "reviewRound", "revisions", "ledger", "mergeRound", "waits", "stops", "decision", "rounds", "answers", "warn", "traced"] as const;

/** The carried fields of a state (and nothing else), with a patch applied. */
function carryOf(state: PrCarry, patch: Partial<PrCarry> = {}): PrCarry {
	const merged: Record<string, unknown> = { ...state, ...patch };
	return Object.fromEntries(CARRY_KEYS.filter((key) => merged[key] !== undefined).map((key) => [key, merged[key]])) as PrCarry;
}
const without = (carry: PrCarry, key: "decision" | "pr"): PrCarry => {
	const { [key]: _dropped, ...rest } = carry;
	return rest as PrCarry;
};
const at = (phase: PlainPhase, carry: PrCarry): Plain => ({ phase, ...carryOf(carry) });

const initialCarry = (): PrCarry => ({ branch: "", sha: "", budget: 0, fixSeq: 0, verifyRound: 0, reviewRound: 0, revisions: 0, mergeRound: 0, waits: 0, stops: 0, rounds: {}, answers: {} });

/** The phase `status` shows: final-check, verify, review, push, open, wait-ci, fix n, wait-merge, needs-you. */
export function prPhaseLabel(state: PrState, carry: Pick<PrCarry, "fixSeq"> = state): string {
	switch (state.phase) {
		case "start":
		case "check":
			return "final-check";
		case "verify":
		case "verdict":
			return "verify";
		case "review":
		case "reviewed":
			return "review";
		case "fix":
		case "fixed":
		case "answer":
			return `fix ${carry.fixSeq}`;
		case "push":
			return "push";
		case "open":
			return "open";
		case "wait-ci":
		case "poll":
		case "nap":
			return "wait-ci";
		case "ready":
		case "merge":
			return "wait-merge";
		case "sync":
			return "sync";
		case "stop":
		case "resume":
			return "needs-you";
	}
}

// ---------------------------------------------------------------------------------------------------------------------
// Words: title, body, fix specs

const TYPES = new Set(["feat", "fix", "chore", "docs", "refactor", "test", "perf", "ci", "build", "style"]);
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const short = (sha: string) => sha.slice(0, 7);

/** The first sentence of the doc's `Objective:` line. */
function objectiveOf(text: string): string {
	const line = /^Objective:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? "";
	return line;
}

/** A conventional title: the type from the branch (`feat/x` → `feat`, else `chore`), the subject from the doc's first heading, else the Objective's first sentence. */
export function prTitle(branch: string, docText: string): string {
	const [prefix, ...rest] = branch.split("/");
	const type = rest.length > 0 && TYPES.has(prefix) ? prefix : "chore";
	const heading = /^# (.+)$/m.exec(docText)?.[1];
	let subject = oneLine(heading ?? objectiveOf(docText).split(/(?<=[.!?])\s/)[0] ?? "").replace(/[.!?]$/, "");
	if (!subject) subject = oneLine(rest.length > 0 ? rest.join("/") : branch).replace(/[-_]+/g, " ");
	// Conventional subjects start lower case, unless the second letter is upper case too (an acronym).
	if (/^[A-Z][a-z0-9]/.test(subject) || subject.length === 1) subject = subject[0].toLowerCase() + subject.slice(1);
	return `${type}: ${subject}`.slice(0, 100);
}

/** The PR body: objective, the tickets with their commits, the risk tier, the review (its verdict, rounds, risk levels, and ledger), and who opened it. */
export function prBody(docText: string, risk: { tier: string; categories: string[] } | undefined, review?: { branch: string; ledger: Ledger; cwd: string }, fixes: readonly TraceFix[] = []): string {
	const trace = traceabilitySection(docText, fixes);
	const tickets = parseTicketList(docText).tickets.map((ticket) => `- ${ticket.id}${ticket.title ? ` ${oneLine(ticket.title)}` : ""} — ${ticket.status ?? "pending"}${ticket.note ? ` ${oneLine(ticket.note)}` : ""}`);
	return [
		"## Objective",
		objectiveOf(docText) || "(see the feature document)",
		"",
		"## Tickets",
		...(tickets.length > 0 ? tickets : ["(none)"]),
		"",
		...(trace.length > 0 ? [...trace, ""] : []),
		`Risk tier: ${risk ? `${risk.tier}${risk.categories.length > 0 ? ` (${risk.categories.join(", ")})` : ""}` : "unknown"}`,
		"",
		...(review ? [...reviewSection(review.branch, review.ledger, review.cwd), ""] : []),
		"Opened by brigadev-runner.",
		"",
	].join("\n");
}

const REPRODUCE = "Reproduce it with a failing test first (RED), then fix it, run the suite (GREEN), and commit. The ticket is done when the suite passes and the fix is committed.";

function fixTitle(origin: Origin, state: PrCarry): string {
	return origin === "ci"
		? `fix the CI failure on ${short(state.sha)}`
		: origin === "verify" ? `fix the verify blockers (round ${state.verifyRound})`
		: origin === "review" ? `fix the review blockers (round ${state.reviewRound ?? 0})`
		: "fix the failing final check";
}

const fixedWhat = (origin: Origin): string => (origin === "ci" ? "CI" : origin === "verify" ? "verify blockers" : origin === "review" ? "review blockers" : "the final check");

/** The r-th conversation (1-based) this task created with `role`, in creation order; undefined when there are fewer. */
async function ownedWithRole(tx: Tx, taskId: TaskId, role: string, round: number): Promise<ConversationId | undefined> {
	let seen = 0;
	let cursor: Parameters<Tx["scanConversations"]>[2];
	// Every page: a loop with many stops and resumes owns many conversations, and a missed one would be created twice.
	do {
		const page = await tx.scanConversations({ ownerTaskId: taskId }, 100, cursor);
		for (const conversation of page.items) {
			if ((await tx.doc(RoleDoc, conversation.id)).role !== role) continue;
			seen += 1;
			if (seen === round) return conversation.id;
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// git and gh

const GIT_TIMEOUT = 120_000;
const GH_TIMEOUT = 60_000;

/** The lib rules take the narrower `ExecFn`. */
const asExec = (deps: PrDeps): ExecFn => execFnOf((command, args, options) => deps.exec(command, args, options));

/** One short line of command output, for a comment or a Log line: no credential, no home directory. */
const trimmed = (text: string) => redact(oneLine(tailOf(text)).slice(-300));

async function gitOut(deps: PrDeps, cwd: string, ...args: string[]): Promise<string | undefined> {
	const result = await deps.exec("git", args, { cwd, timeout: GIT_TIMEOUT });
	return result.code === 0 ? result.stdout.trim() : undefined;
}

/** The content of the worktree as one tree id (every file as it is on disk, in a throwaway index): a read-only run leaves it as it was, also in a file that was dirty before. */
async function worktreeFingerprint(cwd: string): Promise<string> {
	return (await worktreeTree(cwd)) ?? "";
}

/** The commits of HEAD that the base does not have (`origin/<base>` when it exists, else the local branch). */
async function commitsAhead(deps: PrDeps, cwd: string, base: string): Promise<number> {
	const remote = await gitOut(deps, cwd, "rev-parse", "--verify", "-q", `refs/remotes/origin/${base}`);
	const count = await gitOut(deps, cwd, "rev-list", "--count", `${remote ? `origin/${base}` : base}..HEAD`);
	return count === undefined ? 0 : Number(count) || 0;
}

/**
 * The base branch as the remote has it now: `git fetch` of the default branch into `refs/remotes/origin/<branch>`, then its commit. Read before the final check
 * and again before the merge, so a base that moved in between is seen.
 */
async function readBase(deps: PrDeps, cwd: string, signal?: AbortSignal): Promise<{ branch: string; sha: string } | { error: string }> {
	const branch = (await readBranchFacts(asExec(deps), cwd)).defaultBranch;
	if (!branch) return { error: "cannot determine the default branch (see `git remote set-head origin <branch>`)" };
	const fetch = () => deps.exec("git", ["fetch", "-q", "--no-tags", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { cwd, timeout: GIT_TIMEOUT });
	let fetched = await fetch();
	// Worktrees share the repository's refs: a sibling loop fetching the same base at the same moment holds the ref's lock. That clears by itself, so it
	// gets more tries before a person is asked; any other failure (offline, auth, a missing branch) stops at once. Each pause has a random spread, so
	// loops that collided do not try again in step; a closed Harness starts no further fetch (it would hold the lock against the next run's own).
	for (let tried = 1; fetched.code !== 0 && tried < FETCH_TRIES && isRefLockError(`${fetched.stderr}\n${fetched.stdout}`); tried++) {
		if (signal?.aborted) break;
		await (deps.pause ?? defaultPrDeps.pause!)(FETCH_PAUSE_MS * tried + Math.floor(Math.random() * FETCH_SPREAD_MS), signal);
		if (signal?.aborted) break;
		fetched = await fetch();
	}
	if (fetched.code !== 0) return { error: `git fetch origin ${branch} failed: ${trimmed(fetched.stderr || fetched.stdout)}` };
	const sha = await gitOut(deps, cwd, "rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}^{commit}`);
	return sha ? { branch, sha } : { error: `cannot read origin/${branch}` };
}

const FETCH_TRIES = 3;
const FETCH_PAUSE_MS = 2_000;
const FETCH_SPREAD_MS = 1_000;
/** git's words for a ref lock another process holds: `cannot lock ref '…'` (files backend, also with `Unable to create '….lock': File exists`), `cannot lock references` (reftable). */
export const isRefLockError = (output: string): boolean => /cannot lock ref|Unable to create '[^']*\.lock'|\.lock': File exists/i.test(output);

/** Whether `ancestor` is in `commit`'s history; undefined when git cannot say. */
async function contains(deps: PrDeps, cwd: string, commit: string, ancestor: string): Promise<boolean | undefined> {
	const result = await deps.exec("git", ["merge-base", "--is-ancestor", ancestor, commit], { cwd, timeout: GIT_TIMEOUT });
	return result.code === 0 ? true : result.code === 1 ? false : undefined;
}

/** No program from the repository's config (the agent's to edit) runs for the runner's own merge: no hooks, no fsmonitor. */
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

interface Live {
	head: string;
	state: string;
	isDraft: boolean;
	rollup: unknown[];
	checks: ChecksSummary;
}

/** The PR as CI and the merge gate need it, or the reason it could not be read. */
async function readLive(deps: PrDeps, cwd: string, number: number): Promise<Live | { error: string }> {
	const result = await deps.exec("gh", ["pr", "view", String(number), "--json", LIVE_FIELDS], { cwd, timeout: GH_TIMEOUT });
	if (result.code !== 0) return { error: trimmed(result.stderr || result.stdout) || "gh pr view failed" };
	try {
		const data = JSON.parse(result.stdout) as Record<string, unknown>;
		const rollup = Array.isArray(data.statusCheckRollup) ? data.statusCheckRollup : [];
		return { head: String(data.headRefOid ?? ""), state: String(data.state ?? "OPEN").toUpperCase(), isDraft: data.isDraft === true, rollup, checks: summarizeChecks(rollup) };
	} catch {
		return { error: "gh pr view did not return JSON" };
	}
}

/**
 * #82: the base GitHub merged the PR onto, the first parent of its merge commit. `--match-head-commit` pins only the head, so a base that moved after the
 * gate's check is merged untested; this reads what happened, to say so (it cannot undo it). The fetch brings the merge commit in.
 */
async function mergedOnto(deps: PrDeps, cwd: string, number: number, signal?: AbortSignal): Promise<{ parent: string } | { error: string }> {
	const view = await deps.exec("gh", ["pr", "view", String(number), "--json", "mergeCommit"], { cwd, timeout: GH_TIMEOUT });
	if (view.code !== 0) return { error: trimmed(view.stderr || view.stdout) || "gh pr view failed" };
	let oid = "";
	try {
		oid = String((JSON.parse(view.stdout) as { mergeCommit?: { oid?: unknown } | null }).mergeCommit?.oid ?? "");
	} catch {
		return { error: "gh pr view did not return JSON" };
	}
	if (!/^[0-9a-f]{40,64}$/.test(oid)) return { error: "GitHub shows no merge commit" };
	const base = await readBase(deps, cwd, signal);
	if ("error" in base) return base;
	const parent = await gitOut(deps, cwd, "rev-parse", "--verify", "-q", `${oid}^1`);
	return parent ? { parent } : { error: `cannot read the first parent of ${short(oid)}` };
}

const checkName = (entry: unknown): string => {
	const record = (entry ?? {}) as Record<string, unknown>;
	return String(record.name ?? record.context ?? record.workflowName ?? "check");
};

/** The failing checks' names, and the filtered failure log of their runs (`gh run view <id> --log-failed`, its tail). */
async function ciFailure(deps: PrDeps, cwd: string, sha: string, rollup: unknown[]): Promise<string> {
	const failing = rollup.filter((entry) => summarizeChecks([entry]).failing > 0);
	const runIds = [...new Set(failing.map((entry) => /\/runs\/(\d+)/.exec(String((entry as Record<string, unknown>).detailsUrl ?? ""))?.[1]).filter((id): id is string => id !== undefined))].slice(0, 2);
	const logs: string[] = [];
	for (const id of runIds) {
		const result = await deps.exec("gh", ["run", "view", id, "--log-failed"], { cwd, timeout: GH_TIMEOUT });
		logs.push(`--- gh run view ${id} --log-failed (tail) ---\n${result.code === 0 ? tailOf(result.stdout) || "(empty)" : `(could not fetch: ${trimmed(result.stderr)})`}`);
	}
	return [`CI failed on ${short(sha)}: ${failing.map(checkName).join(", ") || "a check"}`, ...logs].join("\n");
}

async function withTempFile<T>(text: string, use: (path: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), "brigadev-pr-"));
	try {
		const path = join(dir, "body.md");
		writeFileSync(path, text);
		return await use(path);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** One Log line through the doc's atomic write, once: a rerun finds the line and writes nothing. Redacted: a Log line quotes command output. */
function logLine(docPath: string, date: string, line: string): void {
	const text = readFileSync(docPath, "utf8");
	const wanted = oneLine(redact(line));
	if (text.split("\n").some((existing) => existing.endsWith(`): ${wanted}`))) return;
	writeFileAtomic(docPath, appendLogLine(text, date, wanted));
}

// ---------------------------------------------------------------------------------------------------------------------
// The task

class Aborted extends Error {}

type Rt = TaskRuntime<PrInput, PrState, PrResult, object>;
type Task<S extends PrState> = RunningTask<PrInput, S, PrResult>;
type Await = <T>(work: Promise<T>) => Promise<T>;
type Step<S extends PrState> = (task: Task<S>, runtime: Rt, context: Context, live: Await) => Promise<void>;

/**
 * A phase that returns quietly when the Harness closes: `live` races each outside call against the abort signal (a call that never returns must not
 * hold the close), and an error after the abort is the close's own.
 */
function phase<S extends PrState>(step: Step<S>) {
	return async (task: Task<S>, runtime: Rt, context: Context): Promise<void> => {
		const live: Await = (work) =>
			new Promise((resolve, reject) => {
				if (runtime.signal.aborted) return reject(new Aborted());
				const stop = () => reject(new Aborted());
				runtime.signal.addEventListener("abort", stop, { once: true });
				work.then(
					(value) => {
						runtime.signal.removeEventListener("abort", stop);
						resolve(value);
					},
					(error) => {
						runtime.signal.removeEventListener("abort", stop);
						reject(error);
					},
				);
			});
		try {
			await step(task, runtime, context, live);
		} catch (error) {
			if (error instanceof Aborted || runtime.signal.aborted) return;
			throw error;
		}
	};
}

/** The PR loop task over its seam (git, gh, the suite), the verifier prompt, and the verdict tool; it creates `brigadev.ticket` children for fixes. */
export function createPrTask(ticketTask: TicketTask, options: PrOptions = {}) {
	const deps = options.deps ?? defaultPrDeps;
	// Pinned once: a worker that rewrites brigadev.json (`check.test`, the risk globs) changes nothing for this runner.
	const settings = options.settings ?? readSettings();
	const shell = options.shell ?? {};
	const suiteRun: SuiteRun = { settings, shellEnv: shell.env ?? defaultContainedEnv(), timeoutMs: shell.timeoutMs ?? doneTimeoutMs(settings) };
	/** The integrity snapshot asks the remote with the real environment, like the PR loop's own git calls. */
	const integrityExec = asExec(deps);
	const verifier = options.verifier ?? loadVerifier();
	const verdictTool = options.verdictTool ?? createVerdictTool();
	const reviewer = options.reviewer ?? loadReviewer();
	const reviewTool = options.reviewTool ?? createReviewTool();
	const meter = options.meter ?? new CostMeter();
	/** Revise rounds before the PR (`review.maxRounds`, pinned with the settings). */
	const maxRounds = reviewRounds(settings).rounds;

	const go = (runtime: Rt, context: Context, next: PrState) => runtime.commit(() => ({ status: "running", checkpoint: next }), context);
	const finish = (runtime: Rt, context: Context, result: PrResult) => runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result } }), context);
	const failTask = (runtime: Rt, context: Context, message: string) => runtime.commit(() => ({ status: "terminal", outcome: { status: "failed", error: { message } } }), context);
	const dateOf = (runtime: Rt) => new Date(runtime.now()).toISOString().slice(0, 10);
	/** Stop for a person: the `stop` phase comments, logs, and parks on `resume`; `resume` continues at `next` with a fresh fix budget. */
	const stop = (runtime: Rt, context: Context, state: PrCarry, reason: string, next: Next) => go(runtime, context, { phase: "stop", reason, next, ...carryOf(state) });
	/** The loop's spend is at its cap: a stop that only `resume --cap` lifts (`cost` marks it for `status`, the comment, and the control). */
	const capStop = (runtime: Rt, context: Context, state: PrCarry, reason: string, next: Plain) => go(runtime, context, { phase: "stop", reason, next, cost: true, ...carryOf(state) });
	/** The loop's spend and cap, when this PR loop belongs to a loop with a ledger and its spend is at the cap. */
	const capReached = async (runtime: Rt, context: Context, input: PrInput): Promise<string | undefined> => {
		if (!input.loop) return undefined;
		const spend = await meter.read(runtime, input.loop, context);
		return reached(spend.spent, spend.cap) ? capMessage(spend.spent, spend.cap) : undefined;
	};

	const merged = async (runtime: Rt, context: Context, state: PrCarry, input: PrInput, note?: string) => {
		const pr = state.pr!;
		logLine(input.docPath, dateOf(runtime), `PR #${pr.number} merged ${short(state.sha)} ${pr.url}`);
		if (note) logLine(input.docPath, dateOf(runtime), note);
		await finish(runtime, context, { status: "merged", number: pr.number, url: pr.url, sha: state.sha });
	};

	/**
	 * One PR comment (redacted). A comment that cannot be posted is a Log line, `PR #n comment failed: <redacted stderr>`, and a warning on the state (`status` shows
	 * it); it never stops the loop. Returns the warning, or undefined when it was posted.
	 */
	const postComment = async (live: Await, runtime: Rt, input: PrInput, number: number, body: string): Promise<string | undefined> => {
		const result = await live(withTempFile(redact(body), (file) => deps.exec("gh", ["pr", "comment", String(number), "--body-file", file], { cwd: input.cwd, timeout: GH_TIMEOUT })));
		if (result.code === 0) return undefined;
		const warning = `PR #${number} comment failed: ${trimmed(result.stderr || result.stdout) || "gh pr comment failed"}`;
		logLine(input.docPath, dateOf(runtime), warning);
		return warning;
	};

	/** A failure to fix: the next fix ticket, with the origin to continue at once it passes. */
	const toFix = (runtime: Rt, context: Context, state: PrCarry, info: FixInfo) => go(runtime, context, { phase: "fix", ...fixInfoOf(info), ...carryOf(state) });
	/** Where a stop continues: the phase that found the failure. */
	const retryPhase = (origin: Origin): PlainPhase => (origin === "ci" ? "wait-ci" : origin);

	/** The ledger file, rewritten from the carried ledger; best effort. */
	const saveLedger = (cwd: string, state: PrCarry) => {
		if (state.ledger && state.branch) writeLedger(cwd, state.branch, state.ledger);
	};

	/**
	 * Verify or review found blockers: one revise round (a fix ticket) while `review.maxRounds` allows, else a stop for a person with the blockers open
	 * in the ledger; `resume` runs the phase again with the rounds counted from 0.
	 */
	const revise = async (runtime: Rt, context: Context, cwd: string, state: PrCarry, info: FixInfo & { origin: "verify" | "review" }, what: string) => {
		const used = state.revisions ?? 0;
		const ledger = state.ledger ?? newLedger("T2", lensesFor(undefined), maxRounds);
		if (used >= maxRounds) {
			const stopped = carryOf(state, { ledger: { ...ledger, open: appendLines([], ...(info.blockers ?? [])) } });
			saveLedger(cwd, stopped);
			const first = (info.blockers ?? [what])[0];
			return stop(runtime, context, stopped, `${what} remain after ${used} of ${maxRounds} revise round${maxRounds === 1 ? "" : "s"}: ${trimmed(first)}`, at(info.origin, stopped));
		}
		// The ledger counts every round; `revisions` only those since the last resume.
		const next = carryOf(state, { revisions: used + 1, ledger: { ...ledger, open: [], rounds: ledger.rounds + 1 } });
		saveLedger(cwd, next);
		await toFix(runtime, context, next, info);
	};

	/**
	 * A read-only run (verify, review) must leave what it must not touch (config and hooks: before any git call that could run one) and the worktree's
	 * content as they were. The reason to stop, or undefined.
	 */
	const readOnlyRunChanged = async (runtime: Rt, context: Context, live: Await, cwd: string, docPath: string, kind: "verify" | "review", round: number): Promise<string | undefined> => {
		const integrityBefore = await runtime.memo<Integrity>(`${kind}.integrity.${round}`, context);
		if (integrityBefore) {
			const changes = compareIntegrity(integrityBefore, await live(takeIntegrity(cwd, integrityExec, { docPath, previous: integrityBefore })));
			if (changes.length > 0) return integrityReason(kind === "verify" ? "verifier" : "reviewer", changes);
		}
		const before = await runtime.memo<string>(`${kind}.before.${round}`, context);
		if (before !== undefined && before !== (await live(worktreeFingerprint(cwd)))) return `the ${kind} run changed the worktree (HEAD or files); it must be read-only`;
		return undefined;
	};

	/**
	 * Start the read-only conversation of `kind` for `round` (once: a rerun after a crash finds the one it created, the `round`-th with that role) and sleep
	 * until it settles, at `then`.
	 */
	const launchReadOnly = async (
		task: Task<Plain>,
		runtime: Rt,
		context: Context,
		live: Await,
		run: { kind: "verify" | "review"; round: number; tool: ToolRegistration; instructions: string; input: string },
		then: (key: string, conversationId: ConversationId) => PrState,
	) => {
		const { cwd, docPath } = task.input;
		const { kind, round } = run;
		// What the loop has spent so far: the conversation's own cap and base (its tools are blocked once the spend reaches the cap).
		const spend = task.input.loop ? await meter.read(runtime, task.input.loop, context) : undefined;
		// The worktree as it is before the run (a read-only run must leave it so), and what the run must not touch (src/integrity.ts).
		await runtime.memo(`${kind}.before.${round}`, await live(worktreeFingerprint(cwd)), context);
		await runtime.memo(`${kind}.integrity.${round}`, await live(takeIntegrity(cwd, integrityExec, { docPath })), context);
		const key = `${kind}-${round}`;
		const role = kind === "verify" ? VERIFY_ROLE : REVIEW_ROLE;
		let conversationId!: ConversationId;
		await runtime.commit(async (tx) => {
			const existing = await ownedWithRole(tx, task.id, role, round);
			if (existing) {
				conversationId = existing;
				return undefined;
			}
			const created = await tx.createConversation({ ownership: { kind: "task", taskId: task.id } });
			const tools = [...(CodingTools.tools ?? []).filter((tool) => tool.name === "read" || tool.name === "bash"), run.tool] as ToolRegistration[];
			await configure(tx, created.id, { model: task.input.model, cwd, tools, instructions: run.instructions, maxTurns: maxTurnsOf(settings) });
			(await tx.doc(RoleDoc, created.id)).role = role;
			if (spend && task.input.loop) await track(tx, task.input.loop, created.id, { cap: spend.cap, base: spend.spent });
			conversationId = created.id;
			return undefined;
		}, context);
		const conversation = await runtime.conversation(conversationId as never, context);
		if (!conversation) throw new Error(`${kind} conversation ${conversationId} is missing`);
		await runtime.commit(async (tx) => {
			await conversation.submit(tx, { type: "input", content: run.input, requestId: `${kind}:${task.id}:round:${round}`, notify: { taskId: task.id, key } });
			return { status: "sleeping", signals: [SubmissionSettled.key(key)], checkpoint: then(key, conversationId) };
		}, context);
	};

	/** The branch's risk; an unknown base means the committed changes were not seen: the safe reading is the high tier. */
	const riskOf = async (live: Await, cwd: string): Promise<{ tier: string; risk: BranchRisk | undefined }> => {
		const risk = await live(branchRisk(asExec(deps), cwd, riskMapFor(settings)));
		return { tier: risk && !risk.baseUnknown ? risk.tier : "T2", risk };
	};

	/** The carried ledger; a loop from before plan-first S9 (a checkpoint without one) gets one for the branch as it is now. */
	const ledgerFor = async (live: Await, cwd: string, state: PrCarry): Promise<Ledger> => {
		if (state.ledger) return state.ledger;
		const { tier, risk } = await riskOf(live, cwd);
		return newLedger(tier, lensesFor(risk), maxRounds);
	};

	/** `<base short>..<HEAD short>`: what a verify or review result covers (the worktree did not move during the read-only run). */
	const candidateOf = async (live: Await, cwd: string, state: PrCarry): Promise<string> => `${state.base ? `${short(state.base)}..` : ""}${short((await live(gitOut(deps, cwd, "rev-parse", "HEAD"))) ?? "")}`;

	return defineTask<PrInput, PrState, PrResult>({
		name: PR_TASK,
		version: 1,
		initial: () => ({ phase: "start", ...initialCarry() }),
		phases: {
			// The branch: HEAD's, read once.
			start: phase<Extract<PrState, { phase: "start" }>>(async (task, runtime, context, live) => {
				const branch = await live(gitOut(deps, task.input.cwd, "symbolic-ref", "--short", "-q", "HEAD"));
				if (!branch) return failTask(runtime, context, "the PR loop needs a branch: HEAD is detached or git cannot answer");
				await go(runtime, context, { phase: "check", ...carryOf(task.state.checkpoint, { branch }) });
			}),

			// 1. final-check: the full suite, recorded as evidence by the runner. A failure is fixed.
			check: phase<Plain>(async (task, runtime, context, live) => {
				// The base this check runs against, so the merge gate can tell it moved. Best effort: unread, the gate goes by whether the pushed commit contains the base.
				const read = await live(readBase(deps, task.input.cwd, runtime.signal));
				const state = "sha" in read ? carryOf(task.state.checkpoint, { base: read.sha }) : task.state.checkpoint;
				const suite = await live(deps.suite(task.input.cwd, runtime.signal, suiteRun));
				if (suite.error) return stop(runtime, context, state, `the final check could not run: ${trimmed(suite.error)}`, at("check", state));
				if (suite.exitCode === 0) return go(runtime, context, at("verify", state));
				await toFix(runtime, context, state, { origin: "check", failure: `The final check (the full suite) failed${suite.exitCode === null ? " (killed)" : ` with exit ${suite.exitCode}`}:\n${suite.tail}` });
			}),

			// 2. verify: T1 and T2 (plan-first S9: no person sees unattended work before the PR). A read-only conversation that ends through the verdict
			// tool; the verdict is read in `verdict`. A T0 branch (tests or docs only) gets neither verify nor review.
			verify: phase<Plain>(async (task, runtime, context, live) => {
				const { cwd, docPath } = task.input;
				const { tier, risk } = await riskOf(live, cwd);
				if (tier === "T0") return go(runtime, context, at("push", task.state.checkpoint));
				// The ledger names the lenses as they are now (a fix can change what the branch touches); its rounds are kept.
				const fresh = newLedger(tier, lensesFor(risk), maxRounds);
				const state = carryOf(task.state.checkpoint, { ledger: task.state.checkpoint.ledger ? { ...task.state.checkpoint.ledger, tier, lenses: fresh.lenses, maxRounds } : fresh });
				// The cost cap, before the verify conversation spends anything.
				const capped = await capReached(runtime, context, task.input);
				if (capped) return capStop(runtime, context, state, capped, at("verify", state));

				const round = state.verifyRound + 1;
				const base = (await live(readBranchFacts(asExec(deps), cwd))).defaultBranch ?? undefined;
				const brief = { docPath, branch: state.branch, ...(base ? { base } : {}), round };
				await launchReadOnly(task, runtime, context, live, { kind: "verify", round, tool: verdictTool, instructions: verifyInstructions(verifier, brief), input: verifyInput(brief) }, (key, conversationId) => ({
					phase: "verdict",
					round,
					key,
					conversationId,
					...carryOf(state, { verifyRound: round }),
				}));
			}),

			verdict: phase<Extract<PrState, { phase: "verdict" }>>(async (task, runtime, context, live) => {
				const state = task.state.checkpoint;
				const { round, key, conversationId } = state;
				const { cwd, docPath } = task.input;
				const changed = await readOnlyRunChanged(runtime, context, live, cwd, docPath, "verify", round);
				if (changed) return stop(runtime, context, state, changed, at("verify", state));
				const verdict = verdictOf(await runtime.snapshot(VerdictDoc, conversationId as never, context));
				if (!verdict) {
					const settled = await runtime.readSignal(SubmissionSettled, key, context);
					const why = settled && "value" in settled && settled.value.status === "unanswered" ? settled.value.reason : "it did not call the verdict tool";
					return stop(runtime, context, state, `the verify run ended without a verdict (${why})`, at("verify", state));
				}
				const ledger: Ledger = { ...(await ledgerFor(live, cwd, state)), candidate: await candidateOf(live, cwd, state) };
				const advisories = verdict.advisories.map((advisory) => `verify: ${advisory.summary}`);
				const blockers = verdict.blockers as Blocker[];
				if (blockers.length === 0) {
					logLine(docPath, dateOf(runtime), `verify round ${round}: clean (${verdict.advisories.length} advisories)`);
					const next = carryOf(state, { ledger: { ...ledger, open: [], verify: appendLines(ledger.verify, `round ${round}: clean (${verdict.advisories.length} advisories)`), advisories: appendLines(ledger.advisories, ...advisories) } });
					saveLedger(cwd, next);
					return go(runtime, context, at("review", next));
				}
				const specs = blockerSpecs(blockers);
				const named = specs.length > 0 ? ` (${specs.join(", ")})` : "";
				logLine(docPath, dateOf(runtime), `verify round ${round}: ${blockers.length} blocker${blockers.length === 1 ? "" : "s"}${named}`);
				const counted = carryOf(state, {
					ledger: { ...ledger, verify: appendLines(ledger.verify, `round ${round}: ${blockers.length} blocker${blockers.length === 1 ? "" : "s"}${named}`), advisories: appendLines(ledger.advisories, ...advisories) },
				});
				const lines = blockers.map((blocker) => ledgerLine(`verify round ${round}: ${blocker.summary}${blocker.spec ? ` (${blocker.spec})` : ""}`));
				await revise(runtime, context, cwd, counted, { origin: "verify", failure: blockersSpec(blockers), specs, blockers: lines }, "verify blockers");
			}),

			// 2b. review: after a clean verify, T1 and T2. A read-only `review-4r` conversation with the branch's lenses, frozen at HEAD; read in `reviewed`.
			review: phase<Plain>(async (task, runtime, context, live) => {
				const { cwd, docPath } = task.input;
				const { tier, risk } = await riskOf(live, cwd);
				if (tier === "T0") return go(runtime, context, at("push", task.state.checkpoint));
				const state = task.state.checkpoint;
				const capped = await capReached(runtime, context, task.input);
				if (capped) return capStop(runtime, context, state, capped, at("review", state));
				const head = await live(gitOut(deps, cwd, "rev-parse", "HEAD"));
				if (!head) return stop(runtime, context, state, "git cannot read HEAD", at("review", state));
				const round = (state.reviewRound ?? 0) + 1;
				const base = (await live(readBranchFacts(asExec(deps), cwd))).defaultBranch ?? undefined;
				const brief = { docPath, branch: state.branch, ...(base ? { base } : {}), head, lenses: lensesFor(risk), round };
				await launchReadOnly(task, runtime, context, live, { kind: "review", round, tool: reviewTool, instructions: reviewInstructions(reviewer, brief), input: reviewInput(brief) }, (key, conversationId) => ({
					phase: "reviewed",
					round,
					key,
					conversationId,
					...carryOf(state, { reviewRound: round }),
				}));
			}),

			reviewed: phase<Extract<PrState, { phase: "reviewed" }>>(async (task, runtime, context, live) => {
				const state = task.state.checkpoint;
				const { round, key, conversationId } = state;
				const { cwd, docPath } = task.input;
				const changed = await readOnlyRunChanged(runtime, context, live, cwd, docPath, "review", round);
				if (changed) return stop(runtime, context, state, changed, at("review", state));
				const result = findingsOf(await runtime.snapshot(FindingsDoc, conversationId as never, context));
				// A failed run is never clean (skills/brigadev-review step 3).
				if (!result) {
					const settled = await runtime.readSignal(SubmissionSettled, key, context);
					const why = settled && "value" in settled && settled.value.status === "unanswered" ? settled.value.reason : "it did not call the findings tool";
					return stop(runtime, context, state, `the review run ended without findings (${why})`, at("review", state));
				}
				// The candidate is the commit this review covered (after a review fix, a later one than verify's).
				const ledger: Ledger = { ...(await ledgerFor(live, cwd, state)), candidate: await candidateOf(live, cwd, state) };
				const blockers = result.findings.filter(isBlocker);
				const line = (finding: (typeof result.findings)[number]) => `${finding.id} ${finding.severity} ${finding.location}: ${finding.claim}`;
				const followUps = result.findings.filter((finding) => finding.cause === "pre-existing" && finding.severity !== "SUGGESTION").map(line);
				const advisories = result.findings.filter((finding) => finding.severity === "WARNING" && finding.cause !== "pre-existing").map(line);
				const suggestions = result.findings.filter((finding) => finding.severity === "SUGGESTION").length;
				const summary = blockers.length === 0 ? `clean (${advisories.length} warning${advisories.length === 1 ? "" : "s"})` : `${blockers.length} blocker${blockers.length === 1 ? "" : "s"}`;
				logLine(docPath, dateOf(runtime), `review round ${round}: ${summary}`);
				const updated: Ledger = {
					...ledger,
					review: appendLines(ledger.review, `round ${round}: ${summary}`),
					followUps: appendLines(ledger.followUps, ...followUps),
					advisories: appendLines(ledger.advisories, ...advisories),
					suggestions: ledger.suggestions + suggestions,
					...(result.risk ? { risk: result.risk } : {}),
				};
				if (blockers.length === 0) {
					const next = carryOf(state, { ledger: { ...updated, open: [] } });
					saveLedger(cwd, next);
					return go(runtime, context, at("push", next));
				}
				const lines = blockers.map((finding) => ledgerLine(line(finding)));
				await revise(runtime, context, cwd, carryOf(state, { ledger: updated }), { origin: "review", failure: findingsSpec(blockers), specs: [], blockers: lines }, "review blockers");
			}),

			// 6. fix: a `brigadev.ticket` child with a synthetic ticket; its decisions park like a normal ticket's.
			fix: phase<Extract<PrState, { phase: "fix" }>>(async (task, runtime, context, live) => {
				const state = task.state.checkpoint;
				const { cwd, docPath } = task.input;
				const fresh = state.ticketId === undefined;
				if (fresh && state.budget >= MAX_FIX_ATTEMPTS) {
					const first = state.failure.split("\n")[0];
					return stop(runtime, context, state, `${MAX_FIX_ATTEMPTS} fix attempts used; the last failure: ${trimmed(first)}`, at(retryPhase(state.origin), state));
				}
				const suite = resolveCommand({ cwd, settings });
				if ("error" in suite) return stop(runtime, context, state, `no test command to prove a fix with: ${trimmed(suite.error)}`, at(retryPhase(state.origin), state));
				// The cost cap, before the fix ticket spends anything (and before the fix budget is charged: a stop at the cap uses none of it).
				const capped = await capReached(runtime, context, task.input);
				if (capped) return capStop(runtime, context, state, capped, at(retryPhase(state.origin), state));
				const model = task.input.model;
				const ticketId = state.ticketId ?? `FIX-${state.fixSeq + 1}`;
				const carry = carryOf(state, fresh ? { budget: state.budget + 1, fixSeq: state.fixSeq + 1 } : {});
				const input: TicketInput = {
					docPath,
					cwd,
					ticketId,
					title: fixTitle(state.origin, carry),
					done: suite.command,
					// Linked to the spec items the verify blockers name (plan-first S9).
					specs: state.specs ?? [],
					spec: `${state.failure}\n\n${REPRODUCE}`,
					// One worker attempt per fix: the budget of 3 counts attempts.
					maxAttempts: 1,
					model,
					...(state.answered ? { decision: state.answered } : {}),
					...(task.input.loop ? { loop: task.input.loop } : {}),
					...(task.input.allowed?.length ? { allowed: task.input.allowed } : {}),
					...(task.input.locked?.length ? { locked: task.input.locked } : {}),
				};
				await runtime.commit(async (tx) => {
					const childId = await tx.createTask(ticketTask, input, { ownership: { kind: "task", taskId: task.id } });
					return {
						status: "waiting",
						checkpoint: { phase: "fixed", ticketId, childId, ...fixInfoOf(state), ...carry },
						on: [childId],
						policy: "allSettled",
					};
				}, context);
			}),

			fixed: phase<Extract<PrState, { phase: "fixed" }>>(async (task, runtime, context) => {
				const state = task.state.checkpoint;
				const { docPath } = task.input;
				const { ticketId, origin } = state;
				const [outcome] = await runtime.outcomes([state.childId], context);

				// The fix worker's run changed what it must not (src/integrity.ts): stop for a person with the list. `resume` accepts the state and starts again at the final
				// check (the fix's own done check never ran), then verify, push, and CI as usual.
				if (outcome.status === "completed" && "integrity" in outcome.result) {
					const carry = without(carryOf(state), "decision");
					return stop(runtime, context, carry, `${ticketId}: ${integrityReason("worker", outcome.result.integrity)}`, at("check", carry));
				}

				// The loop's spend was at its cap before the fix worker's attempt (a cap lowered meanwhile): stop like the fix phase does; `resume --cap` goes on.
				if (outcome.status === "completed" && "capped" in outcome.result) {
					const carry = without(carryOf(state), "decision");
					return capStop(runtime, context, carry, capMessage(outcome.result.capped.spent, outcome.result.capped.cap), at(retryPhase(origin), carry));
				}

				// The fix worker asked a question: park on its key, like a ticket decision. It used no attempt.
				if (outcome.status === "completed" && "decision" in outcome.result) {
					const asked = outcome.result.decision;
					const round = (state.rounds[ticketId] ?? 0) + 1;
					const key = decisionKey(ticketId, round);
					const until = await runtime.memo<number>(`until.${key}`, runtime.now() + DECISION_DEADLINE_MS, context);
					logLine(docPath, dateOf(runtime), `${ticketId} blocked: needs you: decision: ${oneLine(asked.question)} (answer: ${answerCommand(docPath, ticketId)})`);
					const open: OpenDecision = { ...asked, ticketId, key, round, until };
					return runtime.commit(
						() => ({
							status: "sleeping",
							signals: [ANSWER.key(key)],
							until,
							checkpoint: { phase: "answer", ticketId, decision: open, ...fixInfoOf(state), ...carryOf(state, { decision: open, rounds: { ...state.rounds, [ticketId]: round } }) },
						}),
						context,
					);
				}
				if (outcome.status === "completed") {
					const specs = state.specs && state.specs.length > 0 ? ` ${state.specs.join(", ")}` : "";
					logLine(docPath, dateOf(runtime), `${ticketId} done ${short("commit" in outcome.result ? outcome.result.commit : "")} (fix for ${fixedWhat(origin)}${specs})`);
					// Traced to its specs in the PR body (plan-first S10); bounded like the ledger's lists.
					let carry = without(carryOf(state, { traced: [...(state.traced ?? []), { id: ticketId, specs: state.specs ?? [] }].slice(-50) }), "decision");
					if (state.blockers && carry.ledger) {
						carry = carryOf(carry, { ledger: { ...carry.ledger, fixed: appendLines(carry.ledger.fixed, ...state.blockers.map((blocker) => `${blocker} (${ticketId})`)) } });
						saveLedger(task.input.cwd, carry);
					}
					// A fix for CI is pushed; a review fix is reviewed again (the lenses re-check it); the final check's and verify's go on to verify again,
					// then review (the fix's own done check was the suite).
					return go(runtime, context, origin === "ci" ? at("push", carry) : origin === "review" ? at("review", carry) : at("verify", carry));
				}
				const reason = outcome.status === "failed" ? outcome.error.message : `fix run ${outcome.status}`;
				const tail = outcome.status === "failed" ? ((outcome.error.detail as { outputTail?: string } | undefined)?.outputTail ?? "") : "";
				const failure = `${state.failure}\n\nA previous fix attempt (${ticketId}) failed: ${reason}${tail ? `\n${tail}` : ""}`;
				await toFix(runtime, context, without(carryOf(state), "decision"), { ...fixInfoOf(state), failure });
			}),

			// After a fix worker's question: the answer reruns the fix ticket with it; no answer in 24 h is a stop.
			answer: phase<Extract<PrState, { phase: "answer" }>>(async (task, runtime, context) => {
				const state = task.state.checkpoint;
				const { decision, ticketId, origin } = state;
				const answer = await runtime.readSignal(ANSWER, decision.key, context);
				const carry = without(carryOf(state), "decision");
				if (answer && "value" in answer) {
					const answered: AnsweredDecision = { question: decision.question, options: decision.options, recommended: decision.recommended, command: decision.command, answer: answer.value.choice, approved: approves(decision, answer.value) };
					logLine(task.input.docPath, dateOf(runtime), `${ticketId} answered: ${oneLine(answer.value.choice)}`);
					return go(runtime, context, { phase: "fix", ...fixInfoOf(state), ticketId, answered, ...carry });
				}
				if (answer) return stop(runtime, context, carry, `no answer to ${ticketId}'s decision within 24 h`, at(retryPhase(origin), carry));
				// Woken by neither: sleep on.
				await runtime.commit(() => ({ status: "sleeping", signals: [ANSWER.key(decision.key)], until: decision.until, checkpoint: { ...state, decision } }), context);
			}),

			// 3. push: never forced; skipped when the remote branch is already at HEAD, so a crash never pushes a commit twice.
			push: phase<Plain>(async (task, runtime, context, live) => {
				const state = task.state.checkpoint;
				const { cwd } = task.input;
				const head = await live(gitOut(deps, cwd, "rev-parse", "HEAD"));
				if (!head) return stop(runtime, context, state, "git cannot read HEAD", at("push", state));
				const remote = await live(deps.exec("git", ["ls-remote", "origin", `refs/heads/${state.branch}`], { cwd, timeout: GIT_TIMEOUT }));
				if (remote.code !== 0) return stop(runtime, context, state, `cannot read origin: ${trimmed(remote.stderr)}`, at("push", state));
				if (remote.stdout.trim().split(/\s+/)[0] !== head) {
					// No hook of the repository runs for the runner's push (its config is the agent's to edit), whatever the global config says.
					const pushed = await live(deps.exec("git", ["-c", "core.hooksPath=/dev/null", "push", "--no-verify", "-u", "origin", `HEAD:${state.branch}`], { cwd, timeout: GIT_TIMEOUT }));
					if (pushed.code !== 0) return stop(runtime, context, state, `git push was refused or failed: ${trimmed(pushed.stderr || pushed.stdout)}`, at("push", state));
				}
				await go(runtime, context, at("open", carryOf(state, { sha: head })));
			}),

			// 4. open: the branch's PR, found first; created only when there is none (and the branch has commits to show).
			open: phase<Plain>(async (task, runtime, context, live) => {
				const state = task.state.checkpoint;
				const { cwd, docPath } = task.input;
				if (state.pr) return go(runtime, context, at("wait-ci", state));
				const found = await live(lookupPr(deps.exec, cwd));
				if (found.status === "unavailable") return stop(runtime, context, state, "cannot read the pull request: gh is missing, not logged in, or offline", at("open", state));
				let pr = found.status === "found" ? found.pr : undefined;
				if (pr && pr.state.toUpperCase() === "CLOSED") return stop(runtime, context, state, `PR #${pr.number} for ${state.branch} is closed`, at("open", state));
				// R4-003: a merged PR of this branch name ends the loop only when it is the PR of the commit pushed now; an older one (a reused branch name) is not ours.
				if (pr && pr.state.toUpperCase() === "MERGED") {
					const view = await live(readLive(deps, cwd, pr.number));
					if ("error" in view || view.head !== state.sha) return stop(runtime, context, state, `an older PR #${pr.number} for this branch is merged; open a new branch`, at("open", state));
				}
				let how = "found";
				if (!pr) {
					const base = (await live(readBranchFacts(asExec(deps), cwd))).defaultBranch;
					if (!base) return stop(runtime, context, state, "cannot determine the default branch (see `git remote set-head origin <branch>`)", at("open", state));
					if ((await live(commitsAhead(deps, cwd, base))) === 0) return stop(runtime, context, state, `${state.branch} has no commits ahead of ${base}: there is nothing to open a PR for`, at("open", state));
					const text = readFileSync(docPath, "utf8");
					const risk = await live(branchRisk(asExec(deps), cwd, riskMapFor(settings)));
					// An unknown base is read as T2 everywhere (verify and review ran so): the risk line says so rather than the T0 of an unseen diff.
					const tier = risk ? (risk.baseUnknown ? "T2 (base unknown)" : risk.tier) : undefined;
					const body = prBody(text, risk && tier ? { tier, categories: Object.keys(risk.categories) } : undefined, state.ledger ? { branch: state.branch, ledger: state.ledger, cwd } : undefined, state.traced ?? []);
					const created = await live(
						withTempFile(body, (file) => deps.exec("gh", ["pr", "create", "--base", base, "--head", state.branch, "--title", prTitle(state.branch, text), "--body-file", file], { cwd, timeout: GH_TIMEOUT })),
					);
					if (created.code !== 0) return stop(runtime, context, state, `gh pr create failed: ${trimmed(created.stderr || created.stdout)}`, at("open", state));
					const after = await live(lookupPr(deps.exec, cwd));
					pr = after.status === "found" ? after.pr : undefined;
					if (!pr) {
						const url = created.stdout.trim().split("\n").at(-1) ?? "";
						const number = Number(/\/pull\/(\d+)/.exec(url)?.[1]);
						if (!number) return stop(runtime, context, state, "gh pr create answered, but the PR cannot be read back", at("open", state));
						pr = { number, url } as never;
					}
					how = "opened";
				}
				logLine(docPath, dateOf(runtime), `PR #${pr!.number} ${how} ${pr!.url}`);
				const carry = carryOf(state, { pr: { number: pr!.number, url: pr!.url } });
				if (pr!.state?.toUpperCase() === "MERGED") return merged(runtime, context, carry, task.input);
				await go(runtime, context, at("wait-ci", carry));
			}),

			// 5. wait-ci: sleep, read, repeat. The deadline (24 h) is memoized once per wait.
			"wait-ci": phase<Plain>(async (task, runtime, context) => {
				const state = task.state.checkpoint;
				const waits = state.waits + 1;
				await runtime.memo(`ci.until.${waits}`, runtime.now() + CI_DEADLINE_MS, context);
				await runtime.commit(() => ({ status: "sleeping", until: runtime.now() + POLL_MS, checkpoint: { phase: "poll", ...carryOf(state, { waits }) } }), context);
			}),

			nap: phase<Extract<PrState, { phase: "nap" }>>(async (task, runtime, context) => {
				const state = task.state.checkpoint;
				await runtime.commit(() => ({ status: "sleeping", until: runtime.now() + POLL_MS, checkpoint: { phase: "poll", ...carryOf(state) } }), context);
			}),

			poll: phase<Extract<PrState, { phase: "poll" }>>(async (task, runtime, context, live) => {
				const state = task.state.checkpoint;
				const { cwd } = task.input;
				const pr = state.pr!;
				const until = await runtime.memo<number>(`ci.until.${state.waits}`, context);
				if (until !== undefined && runtime.now() >= until) return stop(runtime, context, state, "CI did not finish within 24 h", at("wait-ci", state));
				const view = await live(readLive(deps, cwd, pr.number));
				// A failed read is transient (the 24 h deadline ends a persistent one): read again after a nap.
				if ("error" in view) return go(runtime, context, { phase: "nap", ...carryOf(state) });
				if (view.state === "MERGED") return merged(runtime, context, state, task.input);
				if (view.state === "CLOSED") return stop(runtime, context, state, `PR #${pr.number} was closed`, at("wait-ci", state));
				// A result for another head (an older push, or one that has not arrived yet) says nothing about this one.
				if (view.head !== state.sha) return go(runtime, context, { phase: "nap", ...carryOf(state) });
				if (view.checks.failing > 0) return toFix(runtime, context, state, { origin: "ci", failure: await live(ciFailure(deps, cwd, state.sha, view.rollup)) });
				if (view.checks.pending > 0) return go(runtime, context, { phase: "nap", ...carryOf(state) });
				// Green, or no checks reported at all: nothing to wait for.
				await go(runtime, context, at("ready", state));
			}),

			// 7. wait-merge: one comment per approval, then park on `brigadev.merge`.
			ready: phase<Plain>(async (task, runtime, context, live) => {
				const state = task.state.checkpoint;
				const { docPath } = task.input;
				const round = state.mergeRound + 1;
				const key = mergeKey(round);
				// Memoized before the comment: a crash between the two loses the comment, it never posts it twice. `status` still shows the command.
				let warn = state.warn;
				if ((await runtime.memo<boolean>(`commented.${key}`, context)) === undefined) {
					await runtime.memo(`commented.${key}`, true, context);
					warn = await postComment(live, runtime, task.input, state.pr!.number, `Ready to merge: run \`${mergeCommand(docPath)}\``);
				}
				const until = await runtime.memo<number>(`until.${key}`, runtime.now() + MERGE_DEADLINE_MS, context);
				await runtime.commit(() => ({ status: "sleeping", signals: [MERGE.key(key)], until, checkpoint: { phase: "merge", key, ...carryOf(state, { mergeRound: round, warn }) } }), context);
			}),

			// The approval arrived: re-read the PR and merge only when it is open, not a draft, still at the pushed commit, and green.
			merge: phase<Extract<PrState, { phase: "merge" }>>(async (task, runtime, context, live) => {
				const state = task.state.checkpoint;
				const { cwd, docPath } = task.input;
				const pr = state.pr!;
				const approval = await runtime.readSignal(MERGE, state.key, context);
				if (!approval) {
					// Woken by neither the signal nor the deadline: sleep on (the deadline is memoized).
					const until = await runtime.memo<number>(`until.${state.key}`, runtime.now() + MERGE_DEADLINE_MS, context);
					return runtime.commit(() => ({ status: "sleeping", signals: [MERGE.key(state.key)], until, checkpoint: { ...state } }), context);
				}
				if ("expired" in approval) return stop(runtime, context, state, "merge approval expired", at("ready", state));

				const view = await live(readLive(deps, cwd, pr.number));
				if ("error" in view) return stop(runtime, context, state, `cannot read PR #${pr.number}: ${view.error}`, at("ready", state));
				if (view.state === "MERGED") return merged(runtime, context, state, task.input);
				if (view.state === "CLOSED") return stop(runtime, context, state, `PR #${pr.number} was closed`, at("wait-ci", state));
				const why = view.isDraft ? "it is a draft" : view.head !== state.sha ? `its head moved to ${short(view.head)} (pushed ${short(state.sha)})` : view.checks.failing > 0 ? "a check is failing" : view.checks.pending > 0 ? "checks are pending" : undefined;
				if (why) {
					logLine(docPath, dateOf(runtime), `PR #${pr.number} not merged: ${why}; waiting for CI again`);
					return go(runtime, context, at("wait-ci", state));
				}
				// S17: the pushed commit does not contain the base as it is now: what would be merged was never tested against it. Merge the base in first;
				// the suite, the push, CI, and a new approval follow. The test is containment, not "moved since the final check": a base that moved before
				// the check (recorded then, absent from the branch) or a loop from before this version (no recorded base) needs the sync just the same.
				const base = await live(readBase(deps, cwd, runtime.signal));
				if ("error" in base) return stop(runtime, context, state, `cannot read the base branch before the merge: ${base.error}`, at("ready", state));
				const has = await live(contains(deps, cwd, state.sha, base.sha));
				if (has === undefined) return stop(runtime, context, state, `git cannot tell whether ${short(state.sha)} contains origin/${base.branch}`, at("ready", state));
				if (!has) {
					logLine(docPath, dateOf(runtime), `base moved ${state.base && state.base !== base.sha ? short(state.base) : "before the check"}..${short(base.sha)}; syncing before merge`);
					return go(runtime, context, { phase: "sync", target: base.sha, ...carryOf(state) });
				}
				// --match-head-commit: GitHub refuses the merge if the head moved after the re-read above.
				const result = await live(deps.exec("gh", ["pr", "merge", String(pr.number), "--merge", "--match-head-commit", state.sha], { cwd, timeout: GH_TIMEOUT }));
				if (result.code !== 0) {
					// A merge that went through but could not answer is not a failure: look again before stopping.
					const after = await live(readLive(deps, cwd, pr.number));
					if (!("error" in after) && after.state === "MERGED") return merged(runtime, context, state, task.input);
					return stop(runtime, context, state, `gh pr merge failed: ${trimmed(result.stderr || result.stdout)}`, at("ready", state));
				}
				// Exit 0 is not a merge: a repository with a merge queue only enqueues the PR. Until GitHub shows it merged, the loop does not end as merged;
				// `resume` waits for CI again, which ends the loop once the PR shows merged (or asks for a new approval if the queue dropped it).
				const now = await live(readLive(deps, cwd, pr.number));
				if (!("error" in now) && now.state !== "MERGED")
					return stop(runtime, context, state, `gh pr merge answered but PR #${pr.number} is not merged yet (a merge queue?): resume once it has merged`, at("wait-ci", state));
				// #82: the base can still move between the containment check and the merge. A first parent the pushed commit contains merges the tested tree;
				// any other was never tested with this branch: the Log says so. Best effort: the PR is merged either way, and a crash before this line skips it.
				const onto = await live(mergedOnto(deps, cwd, pr.number, runtime.signal));
				const tested = "error" in onto || onto.parent === base.sha ? undefined : await live(contains(deps, cwd, state.sha, onto.parent));
				const note =
					"error" in onto ? `PR #${pr.number} merged; cannot check the base it merged onto: ${onto.error}`
					: onto.parent === base.sha || tested === true ? undefined
					: tested === undefined ? `PR #${pr.number} merged; cannot check the base it merged onto: git cannot tell whether ${short(state.sha)} contains ${short(onto.parent)}`
					: `PR #${pr.number} merged onto ${short(onto.parent)}, not the tested base ${short(base.sha)}: the merged tree was never tested (require branches to be up to date before merging)`;
				await merged(runtime, context, state, task.input, note);
			}),

			// S17: merge the moved base (the exact commit the merge gate read) into the branch, then the final check again. Safe to rerun: a merge that already landed
			// (the target is in HEAD's history) is not repeated, and one a crash left half done (MERGE_HEAD) is aborted and made again. A conflict is aborted, so the
			// worktree is clean, and stops for a person; `resume` comes back here with the same target: a conflict nobody resolved stops again at
			// once, and a base the person merged in (the target in HEAD's history) goes on to the final check. #91: a target the base no longer has (force-pushed, or
			// pruned) is not merged: the sync starts over with the base as it is now, so a resume is never stuck on a commit that is gone.
			sync: phase<Extract<PrState, { phase: "sync" }>>(async (task, runtime, context, live) => {
				const state = task.state.checkpoint;
				const { cwd } = task.input;
				const carry = carryOf(state);
				const abort = async () => (await live(deps.exec("git", [...NO_HOOKS, "merge", "--abort"], { cwd, timeout: GIT_TIMEOUT }))).code === 0;
				// Every git call here runs without the repository's hooks and fsmonitor: `git diff` refreshes the index, which would run a configured fsmonitor.
				const git = (...args: string[]) => live(gitOut(deps, cwd, ...NO_HOOKS, ...args));
				const stuck = "git merge --abort failed: the worktree is mid-merge; run `git merge --abort` in it, then resume";
				const again: Sync = { phase: "sync", target: state.target, ...carry };
				if (await git("rev-parse", "-q", "--verify", "MERGE_HEAD")) {
					// A merge in progress with nothing left unmerged is a resolution the person staged and has not committed: never abort it.
					const unmerged = await git("diff", "--name-only", "--diff-filter=U");
					if (unmerged === "") return stop(runtime, context, carry, `the merge of the base is resolved but not committed in ${cwd}: commit it (\`git commit --no-edit\`), then resume`, again);
					if (!(await abort())) return stop(runtime, context, carry, stuck, again);
				}
				const head = await git("rev-parse", "HEAD");
				if (head && (await live(contains(deps, cwd, head, state.target)))) return go(runtime, context, at("check", carry));
				const base = await live(readBase(deps, cwd, runtime.signal));
				if ("error" in base) return stop(runtime, context, carry, `cannot read the base branch before the sync: ${base.error}`, again);
				// Not "false" only: a pruned target is a commit git cannot find, which is just as gone. A target that is the base itself is merged: a git that fails
				// on every call then stops at the merge below instead of retargeting forever.
				if (base.sha !== state.target && (await live(contains(deps, cwd, base.sha, state.target))) !== true) {
					logLine(task.input.docPath, dateOf(runtime), `origin/${base.branch} no longer has ${short(state.target)} (force-pushed?); syncing with ${short(base.sha)}`);
					return go(runtime, context, { phase: "sync", target: base.sha, ...carry });
				}
				const merged = await live(deps.exec("git", [...NO_HOOKS, "merge", "--no-edit", state.target], { cwd, timeout: GIT_TIMEOUT }));
				if (merged.code === 0) return go(runtime, context, at("check", carry));
				const conflicts = (await git("diff", "--name-only", "--diff-filter=U")) ?? "";
				if ((await git("rev-parse", "-q", "--verify", "MERGE_HEAD")) && !(await abort())) return stop(runtime, context, carry, stuck, again);
				const files = conflicts.split("\n").filter(Boolean);
				const reason = files.length > 0 ? `base moved and the merge conflicts: ${files.join(", ")} (merge ${short(state.target)} into the branch in ${cwd}, then resume)` : `base moved and git merge failed: ${trimmed(merged.stderr || merged.stdout)}`;
				await stop(runtime, context, carry, reason, again);
			}),

			// needs-you: one PR comment (when a PR exists), one Log line, then park on `resume`. Both are once per stop.
			stop: phase<Extract<PrState, { phase: "stop" }>>(async (task, runtime, context, live) => {
				const state = task.state.checkpoint;
				const { docPath } = task.input;
				const n = state.stops + 1;
				let warn = state.warn;
				if (state.pr && (await runtime.memo<boolean>(`commented.stop.${n}`, context)) === undefined) {
					await runtime.memo(`commented.stop.${n}`, true, context);
					const resume = state.cost ? `brigadev-runner resume ${docPath} --cap <dollars>` : `brigadev-runner resume ${docPath}`;
					warn = await postComment(live, runtime, task.input, state.pr.number, `Needs you: ${state.reason}\n\nWhen it is sorted out, run \`${resume}\`: the runner continues where it stopped.`);
				}
				logLine(docPath, dateOf(runtime), `PR loop needs you (${n}): ${state.reason}`);
				const key = resumeKey(n);
				await runtime.commit(
					() => ({ status: "sleeping", signals: [RESUME.key(key)], checkpoint: { phase: "resume", reason: state.reason, key, next: { ...state.next, stops: n }, ...(state.cost ? { cost: true as const } : {}), ...carryOf(state, { stops: n, warn }) } }),
					context,
				);
			}),

			// After `resume`: back to the phase that stopped, with a fresh fix budget and fresh revise rounds.
			resume: phase<Extract<PrState, { phase: "resume" }>>(async (task, runtime, context) => {
				const { next } = task.state.checkpoint;
				await go(runtime, context, { ...next, budget: 0, revisions: 0 });
			}),
		},
		abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
	});
}
