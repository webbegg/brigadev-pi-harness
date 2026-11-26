// The queue (S15): every loop in the runner's store (each doc started with `start`, live or ended), as one compact list, with the backport PRs (S16) of each loop's
// merged PR. Read-only: `status` with no doc prints it, and the board publishes it as its `brigadev_queue` snapshot (redacted by the board's gate, like everything it shows).
import { readBackports, type BackportRecord } from "./backport.ts";
import { loopState } from "./control.ts";
import { dollars } from "./cost.ts";
import type { LoopStatus, Runner } from "./runner.ts";

export interface QueueLoop {
	taskId: string;
	docPath: string;
	/** As `status` prints it: the PR loop's phase (`pr: wait-ci`) while it runs, else the loop's state (`sleeping (waiting for 1 decision)`, `paused: <reason>`, `done`, ...). */
	phase: string;
	spent?: number;
	cap?: number;
	/** What waits on a person: open decisions (the loop's and a fix ticket's), a pause, a PR loop stop, a merge approval. */
	needsYou: number;
	/** The PR the PR loop opened (or merged). */
	pr?: { number?: number; url?: string };
	/** The backports of this loop's PR. */
	backports: BackportRecord[];
}

export interface Queue {
	loops: QueueLoop[];
	/** Backports of PRs no loop in the store opened (or merged). */
	backports: BackportRecord[];
}

/** How many things of a loop wait on a person. */
export function needsYouOf(status: LoopStatus): number {
	const pr = status.pr;
	return status.decisions.length + (pr?.decisions.length ?? 0) + (status.state === "paused" ? 1 : 0) + (pr?.resumeKey !== undefined ? 1 : 0) + (pr?.mergeKey !== undefined ? 1 : 0);
}

/** The queue from the loops' statuses and the backport records: plain data, testable without a store. */
export function queueOf(statuses: LoopStatus[], records: BackportRecord[]): Queue {
	const claimed = new Set<BackportRecord>();
	const loops = statuses.map((status): QueueLoop => {
		const number = status.pr?.number ?? status.merged?.number;
		const url = status.pr?.url ?? status.merged?.url;
		const backports = number === undefined ? [] : records.filter((record) => record.number === number);
		for (const record of backports) claimed.add(record);
		return {
			taskId: String(status.taskId),
			docPath: status.docPath,
			phase: status.pr ? `pr: ${status.pr.phase}` : loopState(status),
			...(status.cost ? { spent: status.cost.spent, cap: status.cost.cap } : {}),
			needsYou: needsYouOf(status),
			...(number !== undefined || url !== undefined ? { pr: { ...(number === undefined ? {} : { number }), ...(url === undefined ? {} : { url }) } } : {}),
			backports,
		};
	});
	return { loops, backports: records.filter((record) => !claimed.has(record)) };
}

/** Every loop of the runner's store, and the backport records of the repo's docs folder. */
export async function readQueue(runner: Runner | undefined, docsDir: string): Promise<Queue> {
	const statuses: LoopStatus[] = [];
	if (runner) for (const id of await runner.loops()) statuses.push(await runner.status(id));
	return queueOf(statuses, readBackports(docsDir));
}

const backportLine = (record: BackportRecord): string => `backport #${record.number} → ${record.target}: ${record.status}${record.status === "opened" ? ` ${record.url ?? ""}` : `: ${record.reason ?? ""}`}`.trimEnd();

/** What `status` with no doc prints. */
export function queueText(queue: Queue): string {
	const lines: string[] = [];
	lines.push(queue.loops.length === 0 ? "queue: no loops" : `queue: ${queue.loops.length} loop${queue.loops.length === 1 ? "" : "s"}`);
	for (const loop of queue.loops) {
		const spend = loop.spent !== undefined && loop.cap !== undefined ? `  spend ${dollars(loop.spent)} of ${dollars(loop.cap)}` : "";
		lines.push(`  ${loop.docPath}  ${loop.phase}${spend}  needs you: ${loop.needsYou}${loop.pr?.url ? `  ${loop.pr.url}` : ""}`);
		for (const record of loop.backports) lines.push(`    ${backportLine(record)}`);
	}
	if (queue.backports.length > 0) {
		lines.push("backports:");
		for (const record of queue.backports) lines.push(`  ${backportLine(record)}`);
	}
	return lines.join("\n");
}
