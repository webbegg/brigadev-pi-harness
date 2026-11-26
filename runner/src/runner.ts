// Opens the Harness for one repo: registry (CodingTools, the guard hook, the check and ask tools, the ticket tasks), a Node environment on each conversation's cwd,
// and helpers to start a loop for a feature doc (once per doc path), see where it is, hand it a signal, and wait for its outcome.
//
// Scheduling is opt-in: opening a runner runs nothing. `start()` and `wait()` enable it (so does `harness.resume()`); `deliver()`, `find()`, and
// `status()` never do, which is what lets `brigadev-runner answer|pause|resume` hand a signal over from a short-lived process.
import { resolve } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import { createRegistry, defineExtension, Harness } from "@earendil-works/pi-durable";
import type { HarnessSettings, ModelRef, Report, SetTimer, SignalResult, SignalToken, Storage, TaskId, Tx } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { canonicalPath } from "../../lib/paths.ts";
import { readSettings } from "../../lib/runtime.ts";
import { createCheckTool } from "./check-tool.ts";
import { createContainment } from "./contain.ts";
import { createAskTool } from "./decision.ts";
import { DEFAULT_CAP, LedgerDoc, setCap, validCap } from "./cost.ts";
import { LoopStartedDifferently } from "./errors.ts";
import { ReapingExecutionEnv, verifyReaping } from "./reaping-env.ts";
import { guardExtension } from "./guard.ts";
import { PR_TASK, prPhaseLabel, type PrDeps, type PrState } from "./pr.ts";
import { RunsCache } from "./runs-cache.ts";
import { decisionKey, deliver } from "./signals.ts";
import { createTasks, defaultDeps, LOOP_TASK, TICKET_TASK, type LoopInput, type PauseKind, type LoopResult, type LoopState, type OpenDecision, type TicketDeps, type TicketInput, type TicketResult, type TicketState } from "./tasks.ts";
import { doneTimeoutMs } from "./shell.ts";
import { createVerdictTool, type Verifier } from "./verify.ts";
import type { Worker } from "./worker.ts";

export interface RunnerOptions {
	storage: Storage;
	models: Models;
	/** The repo (worktree) the worker edits and commits in. */
	cwd: string;
	/** The model the loop and its workers run with. */
	model: ModelRef;
	/** Shell and git effects of the ticket task; tests pass their own. */
	deps?: TicketDeps;
	/** git, gh, and the suite of the PR loop; tests pass a fake `gh` and a real git against a local remote. */
	prDeps?: PrDeps;
	worker?: Worker;
	/** The verify conversation's prompt (default: assets/agents/brigadev-verify.md). */
	verifier?: Verifier;
	/** pi-durable run policy (retry, progress intervals, ...); defaults otherwise. */
	settings?: HarnessSettings;
	context?: Context;
	onReport?: (report: Report) => void;
	/** The Harness clock and timers (sleep deadlines are stored on this clock); tests pass a manual one. */
	now?: () => number;
	setTimer?: SetTimer;
	/** Open for reading only (`status`): nothing is recovered, written, or scheduled. The storage must be opened read-only too where it has such an option. */
	readOnly?: boolean;
	/** The environment the agent's processes are derived from (default `process.env`): the contained environment removes its credentials (src/contain.ts). */
	env?: NodeJS.ProcessEnv;
}

/** How a ticket task outside a loop ended (`runTicket`). */
export type TicketOutcome =
	| { status: "completed"; result: TicketResult }
	| { status: "failed"; error: { message: string; detail?: unknown } }
	| { status: "aborted" | "orphaned" | "faulted"; reason?: string; error?: { message: string } };

export type LoopOutcome =
	| { status: "completed"; result: LoopResult }
	| { status: "failed"; error: { message: string; detail?: unknown } }
	| { status: "aborted" | "orphaned" | "faulted"; reason?: string; error?: { message: string } };

/**
 * What `settle()` returns while the loop is parked: asleep on a person (open decisions, a merge approval, a PR loop stop) or on `resume` (`paused`), with
 * nothing left to run in this process. `pr` is set while the PR loop is the one parked. A CI wait is not parked: its poll is a timer of this process.
 */
export type Waiting = { status: "waiting"; paused?: string; decisions: string[]; pr?: { phase: string; url?: string; reason?: string } };

/** The PR loop child, as `status` shows it. */
export interface PrStatus {
	taskId: TaskId;
	/** final-check, verify, push, open, wait-ci, `fix <n>`, wait-merge, needs-you. */
	phase: string;
	/** The task is asleep (a poll timer, a signal wait), not between phases. */
	asleep: boolean;
	url?: string;
	number?: number;
	/** The commit the branch was last pushed at: what a merge approval is for. */
	sha?: string;
	/** Why it stopped (phase needs-you). */
	reason?: string;
	/** The open decision of a fix ticket, answered with `answer` like a ticket's. */
	decisions: OpenDecision[];
	lastKeys: Record<string, string>;
	/** The key `resume` is delivered under while the PR loop waits in needs-you. */
	resumeKey?: string;
	/** The stop is the loop's cost cap: only `resume --cap` lifts it. */
	costCap?: boolean;
	/** The key `merge` is delivered under while the PR loop waits for the merge approval. */
	mergeKey?: string;
	/** The last PR comment that could not be posted. */
	warning?: string;
}

/**
 * One ticket's latest worker run, as the board shows it (`ticketRuns`): live or how it ended, its attempts, and the worker's most recent tool calls read from its
 * conversation in the store. A ticket that ran again (after a decision, or a `resume`) shows its latest run. `FIX-n` tickets of the PR loop are included.
 */
export interface TicketRun {
	ticketId: string;
	taskId: TaskId;
	/** The task has not ended: the worker runs, or the ticket waits for its done check. */
	live: boolean;
	/** How the run ended; absent while live. */
	end?: "commit" | "decision" | "integrity" | "cost" | "failed" | "aborted";
	/** The attempt in progress while live; the attempts used when it ended. */
	attempts: number;
	maxAttempts: number;
	commit?: string;
	/** The failure message of a failed run. */
	failure?: string;
	/** The end of the failing done check's output. */
	outputTail?: string;
	startedAt?: number;
	endedAt?: number;
	/** What the ticket's worker conversations cost, in dollars (`pi.usage`, every attempt). */
	cost?: number;
	/** The worker's last tool calls, oldest first, with their raw arguments (the caller summarizes and redacts them). */
	steps: Array<{ tool: string; args: unknown }>;
}

/** Where a loop is, read from its task record. `paused` and `decisions` come from the checkpoint; a finished loop has neither. */
export interface LoopStatus {
	taskId: TaskId<LoopResult>;
	docPath: string;
	state: "running" | "sleeping" | "paused" | "done" | "stalled" | "failed" | "aborted";
	/** Why it is paused, why it failed, or what it is waiting on. */
	reason?: string;
	/** Why it is paused: `cost` is the cost cap (only `resume --cap` lifts it). */
	kind?: PauseKind;
	/** What the loop's conversations cost so far (`pi.usage`, failed attempts included) and its cap, in dollars. */
	cost?: { spent: number; cap: number };
	/** The ticket IDs a stalled loop waits on. */
	waiting?: string[];
	/** Open decisions, with their options, deadlines, and keys. */
	decisions: OpenDecision[];
	/** The latest decision key per ticket, answered or not (a late answer to it is a final `duplicate` or `closed`). */
	lastKeys: Record<string, string>;
	/** `pause-<epoch>` is the key of the next pause request. */
	epoch: number;
	/** The key `resume` is delivered under while paused. */
	resumeKey?: string;
	/** The PR loop, while it runs. */
	pr?: PrStatus;
	/** What the user asked when the loop was first started (the stored input): `start` cannot change it. */
	started?: { pr: boolean; cwd: string };
	/** The merged PR, once the loop ended `merged`. */
	merged?: { url: string; number: number };
}

export interface Runner {
	harness: Harness;
	/** The resolved repo directory workers run in. */
	cwd: string;
	/**
	 * Start the loop for a doc. Idempotent per doc path: a second call returns the same task, also after a restart. Enables scheduling. `cap` is the loop's dollar cost cap
	 * (a positive number; default $5): stored durably with the loop, kept by a start without it, changed by a start with it (read by the next boundary: not by a conversation already running).
	 */
	start(docPath: string, options?: { maxAttempts?: number; pr?: boolean; cap?: number }): Promise<TaskId<LoopResult>>;
	/** The loop already started for a doc, or undefined. Starts nothing. */
	find(docPath: string): Promise<TaskId<LoopResult> | undefined>;
	/** S15: every loop in the store (one per doc started with `start`), live or ended, oldest first. A storage read: starts nothing, works read-only. */
	loops(): Promise<Array<TaskId<LoopResult>>>;
	/** Wait for the loop's outcome. Enables scheduling, so after a reopen this also resumes interrupted work. Does not return for a loop that sleeps: see `settle`. */
	wait(taskId: TaskId<LoopResult>): Promise<LoopOutcome>;
	/**
	 * Wait until the loop ends (its outcome) or parks: asleep on a decision or a pause with nothing runnable in this process, so the process
	 * could exit and the loop would continue from storage. Does not enable scheduling: call `start()` first.
	 */
	settle(taskId: TaskId<LoopResult>): Promise<LoopOutcome | Waiting>;
	status(taskId: TaskId<LoopResult>): Promise<LoopStatus>;
	/** Every ticket the loop (and its PR loop) ran, newest run per ticket, from storage reads only: it works on any open Runner and commits nothing. */
	ticketRuns(taskId: TaskId<LoopResult>): Promise<TicketRun[]>;
	/**
	 * Deliver a signal to the loop (or to its PR loop child: `status().pr.taskId`) in one commit, without scheduling anything. With `cap`, the loop's cost cap is set to `dollars`
	 * in the same commit when (and only when) the signal is delivered.
	 */
	deliver<T>(taskId: TaskId, token: SignalToken<T>, key: string, value: T, options?: { cap?: { loop: TaskId; dollars: number } }): Promise<SignalResult>;
	/**
	 * Run one `brigadev.ticket` outside a loop (S16: a backport's conflict worker) in this runner's worktree, with its model, and wait for it. A live ticket task for the same
	 * ticket and worktree (a run that was interrupted) is waited for instead of starting a second. No loop: no cost cap (the run is bounded by `runner.maxTurns`). Enables scheduling.
	 */
	runTicket(input: Omit<TicketInput, "model" | "cwd">): Promise<TicketOutcome>;
	close(): Promise<void>;
}

export { LoopStartedDifferently };

const SETTLE_POLL_MS = 20;
/** How many of a worker conversation's newest entries are read for its recent tool calls, and how many calls are kept. */
const STEP_WINDOW_ENTRIES = 60;
const STEPS_KEPT = 8;
/** `ticketRuns` scans the store's ticket and PR tasks newest first: a first page of a few rows (a steady-state refresh reads that and stops at the mark), doubling up to a page. */
const FIRST_SCAN_PAGE = 2;
const MAX_SCAN_PAGE = 100;
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** H4's hook into pi-durable is checked once per process (a trivial command through the real environment), at start-up, so an upgrade that breaks it fails here. */
let reapingChecked: Promise<void> | undefined;

export async function openRunner(options: RunnerOptions): Promise<Runner> {
	const context = options.context ?? BACKGROUND_CONTEXT;
	const cwd = resolve(options.cwd);
	if (options.readOnly !== true) await (reapingChecked ??= verifyReaping(new ReapingExecutionEnv({ cwd }), context));
	// B1: the credentials stay with the runner. Everything that runs the agent's code gets this environment; the PR loop's own git/gh calls do not.
	const containment = createContainment(options.env ?? process.env, { create: options.readOnly !== true });
	// B2: the brigadev settings (`check.test`, the permission mode, the risk globs) are read once; a worker that rewrites brigadev.json changes nothing for this runner.
	const pinned = readSettings();
	const settings = () => pinned;
	const shell = { env: containment.env, timeoutMs: doneTimeoutMs(pinned) };
	const checkTool = createCheckTool({ cwd, settings, shellEnv: containment.env, maxTimeoutMs: shell.timeoutMs });
	const askTool = createAskTool();
	const verdictTool = createVerdictTool();
	const { loop, ticket, pr, meter } = createTasks(options.deps ?? defaultDeps, options.worker, [checkTool, askTool], { deps: options.prDeps, verifier: options.verifier, verdictTool, settings: pinned, shell }, shell);
	const registry = createRegistry();
	registry.install(CodingTools);
	// S5: every tool call of a worker conversation (nested ones too) goes through the brigadev guard rules.
	registry.install(guardExtension({ cwd, settings }));
	registry.install(defineExtension({ name: "brigadev-check", tools: [checkTool] }));
	registry.install(defineExtension({ name: "brigadev-decision", tools: [askTool] }));
	registry.install(defineExtension({ name: "brigadev-verify", tools: [verdictTool] }));
	registry.install(defineExtension({ name: "brigadev-runner", tasks: [loop, ticket, pr] }));

	const harness = await Harness.open(
		options.storage,
		{
			models: options.models,
			registry,
			settings: options.settings,
			// H4: a bash call's processes end with the call (their own group, no terminal; see src/reaping-env.ts).
			env: (target) => new ReapingExecutionEnv({ cwd: target.cwd ?? cwd, shellEnv: containment.env }),
			onReport: options.onReport,
			...(options.now ? { now: options.now } : {}),
			...(options.setTimer ? { setTimer: options.setTimer } : {}),
			...(options.readOnly ? { readOnly: true } : {}),
		},
		context,
	);
	const root = await harness.root(context, { agent: { model: options.model, cwd } });

	/** One loop per doc path: look through every loop task, live or ended. */
	const findIn = async (tx: Tx, path: string): Promise<TaskId<LoopResult> | undefined> => {
		let cursor: Awaited<ReturnType<typeof tx.scanTasks>>["next"];
		do {
			const page = await tx.scanTasks({ kind: LOOP_TASK }, 100, cursor);
			const found = page.items.find((record) => (record.input as LoopInput).docPath === path);
			if (found) return found.id as TaskId<LoopResult>;
			cursor = page.next;
		} while (cursor);
		return undefined;
	};

	const outcomeOf = (outcome: { status: string } & Record<string, unknown>): LoopOutcome => {
		if (outcome.status === "completed") return { status: "completed", result: outcome.result as LoopResult };
		if (outcome.status === "failed") return { status: "failed", error: outcome.error as { message: string } };
		return outcome as LoopOutcome;
	};

	/** The PR loop child of a loop that waits for it; undefined once it ended (the loop folds its outcome next). */
	const prStatusOf = async (childId: TaskId): Promise<PrStatus | undefined> => {
		const child = await harness.getTask(childId, context);
		if (!child || child.state.status === "terminal" || child.state.status === "completing") return undefined;
		const state = child.state.checkpoint as PrState;
		return {
			taskId: childId,
			phase: prPhaseLabel(state),
			asleep: child.state.status === "sleeping",
			...(state.pr ? { url: state.pr.url, number: state.pr.number } : {}),
			...(state.sha ? { sha: state.sha } : {}),
			...(state.phase === "stop" || state.phase === "resume" ? { reason: state.reason } : {}),
			...((state.phase === "stop" || state.phase === "resume") && state.cost === true ? { costCap: true } : {}),
			decisions: state.decision ? [state.decision] : [],
			lastKeys: Object.fromEntries(Object.entries(state.rounds ?? {}).map(([id, round]) => [id, decisionKey(id, round)])),
			...(state.phase === "resume" ? { resumeKey: state.key } : {}),
			...(state.phase === "merge" ? { mergeKey: state.key } : {}),
			...(state.warn ? { warning: state.warn } : {}),
		};
	};

	/** The tool calls of a ticket task's latest worker conversation, from the store: the newest entries only, oldest first. `ticketRuns` reads a finished task's once. */
	const stepsOf = async (taskId: TaskId): Promise<TicketRun["steps"]> => {
		const steps: TicketRun["steps"] = [];
		try {
			const [conversation] = (await options.storage.scanConversations({ ownerTaskId: taskId, order: "descending" }, 1, undefined, context)).items;
			if (conversation) {
				const page = await options.storage.scanEntries({ conversationId: conversation.id, order: "descending" }, STEP_WINDOW_ENTRIES, undefined, context);
				for (const entry of [...page.items].reverse()) {
					const message = entry.model?.[0];
					if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
					for (const part of message.content as Array<{ type?: string; name?: string; arguments?: unknown }>) {
						if (part.type === "toolCall" && typeof part.name === "string") steps.push({ tool: part.name, args: part.arguments });
					}
				}
			}
		} catch {
			// Steps are a nicety of the board: a store that cannot answer shows a card without them.
		}
		return steps.slice(-STEPS_KEPT);
	};

	type TaskRow = Awaited<ReturnType<Storage["scanTasks"]>>["items"][number];
	const isFinished = (record: TaskRow): boolean => record.state.status === "terminal" || record.state.status === "completing";
	/** R4-001: what `ticketRuns` remembers per loop (see src/runs-cache.ts). */
	const runsCache = new RunsCache();

	/** The `kind` tasks with an id above `mark`, oldest first. Scanned newest first, in pages that grow from a few rows, and stopped at the first row at or below the mark: the store's older history is not read. */
	const newerThan = async (kind: string, mark: number): Promise<TaskRow[]> => {
		const rows: TaskRow[] = [];
		let limit = FIRST_SCAN_PAGE;
		let cursor: Awaited<ReturnType<Storage["scanTasks"]>>["next"];
		for (;;) {
			const page = await options.storage.scanTasks({ kind, order: "descending" }, limit, cursor, context);
			for (const record of page.items) {
				if (Number(record.id) <= mark) return rows.reverse();
				rows.push(record);
			}
			if (!page.next) return rows.reverse();
			cursor = page.next;
			limit = Math.min(limit * 2, MAX_SCAN_PAGE);
		}
	};

	/** What a ticket task's worker conversations cost (every attempt's, from their `pi.usage`); 0 when a read fails (a card shows what it can). */
	const costOf = async (taskId: TaskId): Promise<number> => {
		try {
			let total = 0;
			for (const conversation of (await options.storage.scanConversations({ ownerTaskId: taskId }, 100, undefined, context)).items) total += await meter.conversation(harness, conversation.id, context);
			return total;
		} catch {
			return 0;
		}
	};

	/** One ticket task as a run: live (its steps are read now) or finished (the caller keeps it). */
	const runOf = async (record: TaskRow): Promise<TicketRun> => {
		const input = record.input as TicketInput;
		const base = { ticketId: input.ticketId, taskId: record.id as TaskId, maxAttempts: input.maxAttempts, cost: await costOf(record.id as TaskId), ...(record.startedAt === undefined ? {} : { startedAt: record.startedAt }), ...(record.endedAt === undefined ? {} : { endedAt: record.endedAt }) };
		if (record.state.status !== "terminal" && record.state.status !== "completing") {
			const attempt = (record.state.checkpoint as TicketState | undefined)?.attempt ?? 1;
			return { ...base, live: true, attempts: attempt, steps: await stepsOf(record.id as TaskId) };
		}
		const outcome = record.state.outcome as { status: string; result?: TicketResult; error?: { message: string; detail?: unknown } };
		const steps = await stepsOf(record.id as TaskId);
		if (outcome.status === "completed" && outcome.result) {
			const result = outcome.result;
			if ("commit" in result) return { ...base, live: false, end: "commit", attempts: result.attempts, commit: result.commit, steps };
			return { ...base, live: false, end: "decision" in result ? "decision" : "capped" in result ? "cost" : "integrity", attempts: result.attempts, steps };
		}
		if (outcome.status === "failed") {
			const detail = outcome.error?.detail as { attempts?: number; outputTail?: string } | undefined;
			return { ...base, live: false, end: "failed", attempts: detail?.attempts ?? input.maxAttempts, failure: outcome.error?.message, ...(detail?.outputTail ? { outputTail: detail.outputTail } : {}), steps };
		}
		return { ...base, live: false, end: "aborted", attempts: 0, steps };
	};

	const runner: Runner = {
		harness,
		cwd,
		async start(docPath, startOptions = {}) {
			const path = resolve(docPath);
			if (startOptions.cap !== undefined && !validCap(startOptions.cap)) throw new RangeError("the cost cap must be a positive number of dollars");
			const input: LoopInput = { docPath: path, cwd, ...(startOptions.maxAttempts === undefined ? {} : { maxAttempts: startOptions.maxAttempts }), ...(startOptions.pr ? { pr: true } : {}) };
			// B5/R3-002: a loop that exists keeps the input it was started with. Starting it again with the PR loop switched, or from another worktree, would
			// silently do something else than what the user asked for (push and open a PR after `--no-pr`; run the guard in a checkout the commits are not in).
			const existing = await runner.find(path);
			const stored = existing === undefined ? undefined : ((await harness.getTask(existing, context))?.input as LoopInput | undefined);
			if (stored) {
				const storedPr = stored.pr === true;
				if (storedPr !== (input.pr === true)) {
					throw new LoopStartedDifferently(
						`this loop was started ${storedPr ? "with the PR loop" : "with --no-pr (tickets only)"} and that cannot change once it has started. Run \`brigadev-runner start ${path}${storedPr ? "" : " --no-pr"}\` to continue it as it was started.`,
					);
				}
				if (canonicalPath(stored.cwd) !== canonicalPath(cwd)) {
					throw new LoopStartedDifferently(`this loop was started in ${stored.cwd} (its branch and commits are there) and cannot move to ${cwd}. Run \`brigadev-runner start ${path}\` from ${stored.cwd}.`);
				}
			}
			// The cap lives in the loop's ledger (src/cost.ts), not in its input: a later `start --cap` changes it, and a start without one keeps the stored one.
			const taskId = await root.commit(async (tx) => {
				const id = (await findIn(tx, path)) ?? (await tx.createTask(loop, input, { ownership: { kind: "conversation" } }));
				const ledger = await tx.doc(LedgerDoc, String(id), { cap: startOptions.cap ?? DEFAULT_CAP });
				if (startOptions.cap !== undefined) ledger.cap = startOptions.cap;
				return id;
			}, context);
			// Committing a task does not start the scheduler; do it here so the loop runs without anyone waiting on it.
			harness.resume();
			return taskId;
		},
		// A plain storage read: no commit, so it also works on a read-only Harness.
		async find(docPath) {
			const path = resolve(docPath);
			let cursor: Awaited<ReturnType<Storage["scanTasks"]>>["next"];
			do {
				const page = await options.storage.scanTasks({ kind: LOOP_TASK }, 100, cursor, context);
				const found = page.items.find((record) => (record.input as LoopInput).docPath === path);
				if (found) return found.id as TaskId<LoopResult>;
				cursor = page.next;
			} while (cursor);
			return undefined;
		},
		async loops() {
			const ids: Array<TaskId<LoopResult>> = [];
			let cursor: Awaited<ReturnType<Storage["scanTasks"]>>["next"];
			do {
				const page = await options.storage.scanTasks({ kind: LOOP_TASK }, 100, cursor, context);
				for (const record of page.items) ids.push(record.id as TaskId<LoopResult>);
				cursor = page.next;
			} while (cursor);
			return ids.sort((a, b) => Number(a) - Number(b));
		},
		async wait(taskId) {
			const settled = await harness.waitForTask(taskId, context);
			return outcomeOf(settled.state.outcome as never);
		},
		async settle(taskId) {
			let quiet = 0;
			for (;;) {
				const record = await harness.getTask(taskId, context);
				if (!record) throw new Error(`no such task ${taskId}`);
				if (record.state.status === "terminal") return outcomeOf(record.state.outcome as never);
				// Asleep (or waiting on a child that is), and nothing in this process can run now: parked. Twice in a row, so a hand-over between phases is not mistaken for it.
				if ((record.state.status === "sleeping" || record.state.status === "waiting") && !harness.wake().active) quiet += 1;
				else quiet = 0;
				if (quiet >= 2) {
					const current = await runner.status(taskId);
					// A CI poll is a timer of this process, not a person: keep waiting for it.
					if (current.pr?.phase === "wait-ci") {
						quiet = 0;
					} else {
						const asks = [...current.decisions, ...(current.pr?.decisions ?? [])].map((decision) => decision.ticketId);
						const where = current.pr ? { pr: { phase: current.pr.phase, ...(current.pr.url ? { url: current.pr.url } : {}), ...(current.pr.reason ? { reason: current.pr.reason } : {}) } } : {};
						return { status: "waiting", ...(current.state === "paused" ? { paused: current.reason } : {}), decisions: asks, ...where };
					}
				}
				await sleep(SETTLE_POLL_MS);
			}
		},
		async status(taskId) {
			const record = await harness.getTask(taskId, context);
			if (!record) throw new Error(`no such task ${taskId}`);
			const docPath = (record.input as LoopInput).docPath;
			const started = { pr: (record.input as LoopInput).pr === true, cwd: (record.input as LoopInput).cwd };
			const cost = await meter.read(harness, String(taskId), context);
			const base = { taskId, docPath, started, cost, decisions: [] as OpenDecision[], lastKeys: {} as Record<string, string>, epoch: 0 };
			if (record.state.status === "terminal" || record.state.status === "completing") {
				const outcome = outcomeOf(record.state.outcome as never);
				if (outcome.status === "completed") {
					const result = outcome.result;
					if (result.status === "merged") return { ...base, state: "done", merged: { url: result.url, number: result.number } };
					if (result.status === "pr-failed") return { ...base, state: "failed", reason: result.reason };
					return result.status === "done" ? { ...base, state: "done" } : { ...base, state: "stalled", waiting: result.waiting };
				}
				if (outcome.status === "failed") return { ...base, state: "failed", reason: outcome.error.message };
				return { ...base, state: "aborted" };
			}
			const checkpoint = record.state.checkpoint as LoopState;
			const working = checkpoint.phase === "resume" ? checkpoint.next : checkpoint;
			const carried = {
				decisions: working.decisions ?? [],
				lastKeys: Object.fromEntries(Object.entries(working.rounds ?? {}).map(([id, round]) => [id, decisionKey(id, round)])),
				epoch: working.epoch ?? 0,
			};
			if (checkpoint.phase === "resume") return { ...base, ...carried, state: "paused", reason: checkpoint.reason, kind: checkpoint.kind, resumeKey: checkpoint.key };
			const pr = checkpoint.phase === "pr-record" ? await prStatusOf(checkpoint.childId as TaskId) : undefined;
			return { ...base, ...carried, ...(pr ? { pr } : {}), state: record.state.status === "sleeping" ? "sleeping" : "running" };
		},
		async ticketRuns(taskId) {
			const loop = runsCache.of(taskId);
			// Tickets first, then PR loops: a PR loop is created before its fix tickets, so a ticket seen here has its PR loop among the ones read next.
			const tickets = await newerThan(TICKET_TASK, loop.mark);
			const prLoops = await newerThan(PR_TASK, loop.mark);
			// A ticket is the loop's child; a PR loop's fix ticket is the PR loop's.
			let blocker: number | undefined;
			const block = (id: number) => void (blocker = blocker === undefined ? id : Math.min(blocker, id));
			for (const record of prLoops) {
				if (record.owner !== taskId) continue;
				loop.owners.add(Number(record.id));
				if (!isFinished(record)) block(Number(record.id));
			}
			const latest = new Map<string, TicketRun>();
			for (const run of [...loop.final.values()].sort((a, b) => Number(a.taskId) - Number(b.taskId))) latest.set(run.ticketId, run);
			for (const record of tickets) {
				if (record.owner === undefined || !loop.owners.has(Number(record.owner))) continue; // another loop's
				const id = Number(record.id);
				let run = loop.final.get(id);
				if (!run) {
					run = await runOf(record);
					if (isFinished(record)) loop.final.set(id, run);
				}
				if (!isFinished(record)) block(id);
				const known = latest.get(run.ticketId);
				if (!known || Number(known.taskId) < id) latest.set(run.ticketId, run);
			}
			// Everything at or below the newest task seen is final, up to the oldest live task of this loop (anything of another loop's is final for this one: its owner never changes).
			const newest = Math.max(loop.mark, ...tickets.map((record) => Number(record.id)), ...prLoops.map((record) => Number(record.id)));
			loop.mark = blocker === undefined ? newest : Math.max(loop.mark, blocker - 1);
			// A run that a later run of the same ticket replaced, and that is below the mark, is never needed again.
			for (const [id, run] of loop.final) if (id <= loop.mark && Number(latest.get(run.ticketId)?.taskId) !== id) loop.final.delete(id);
			runsCache.settle(loop);
			return [...latest.values()];
		},
		async runTicket(ticketInput) {
			const input: TicketInput = { ...ticketInput, cwd, model: options.model };
			let id: TaskId<TicketResult> | undefined;
			let cursor: Awaited<ReturnType<Storage["scanTasks"]>>["next"];
			do {
				const page = await options.storage.scanTasks({ kind: TICKET_TASK }, 100, cursor, context);
				const found = page.items.find((record) => !isFinished(record) && (record.input as TicketInput).ticketId === input.ticketId && canonicalPath((record.input as TicketInput).cwd) === canonicalPath(cwd));
				if (found) id = found.id as TaskId<TicketResult>;
				cursor = page.next;
			} while (cursor && id === undefined);
			id ??= await root.commit((tx) => tx.createTask(ticket, input, { ownership: { kind: "conversation" } }), context);
			harness.resume();
			const settled = await harness.waitForTask(id, context);
			return settled.state.outcome as TicketOutcome;
		},
		deliver: (taskId, token, key, value, deliverOptions) =>
			deliver(harness, taskId, token, key, value, context, deliverOptions?.cap ? (tx) => setCap(tx, String(deliverOptions.cap!.loop), deliverOptions.cap!.dollars) : undefined),
		close: async () => {
			try {
				await harness.close(context);
			} finally {
				containment.dispose();
			}
		},
	};
	return runner;
}
