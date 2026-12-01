// The ready gate and the approval receipt of a feature document (plan-first-workflow S1, S2). Pi-free: the `/brigadev:ready`
// command and the headless runner share it.
//
// A plan is ready when the runner can execute its ticket list and its specs are resolved, checked, and covered. The user
// approves one exact version: `Approved: sha256:<16 hex> (<date>)` in the header, over everything above `## Log` except that
// line and the tickets' status tails, so the runner's write-back and new Log lines never invalidate it, and any change to the
// header, a spec, or a ticket's plan fields does. Only deterministic code writes the line (`approvePlan`); the guard blocks
// the agent from writing it.
//
// The plan review (S8) leaves a second receipt, `Reviewed: sha256:<16 hex> (<date>) P0 <n>, P1 <n>, P2 <n>, P3 <n>`, also outside
// the fingerprint and written only by code (lib/plan-review.ts) from the reviewer's result. Ready needs one for the current
// version with no open P0–P2: a correction changes the fingerprint, so it needs a new complete review.
import { createHash } from "node:crypto";
import { appendLogLine, expectFailInner, parseTicketList, sectionRange, specLines, ticketPlanText, validateForRun } from "./ticket-list.ts";

export interface GateCheck {
	name: "runnable" | "specs" | "specs resolve" | "specs checked" | "specs covered" | "reviewed";
	ok: boolean;
	problems: string[];
}

export interface ReadyGate {
	ok: boolean;
	checks: GateCheck[];
	fingerprint: string;
}

export interface Approval {
	fingerprint: string;
	date: string;
}

export type ApprovalState = "missing" | "current" | "stale";

/** A plan review finding's severity: P0–P2 block ready, P3 does not. */
export const SEVERITIES = ["P0", "P1", "P2", "P3"] as const;
export type Severity = (typeof SEVERITIES)[number];
export const BLOCKING: readonly Severity[] = ["P0", "P1", "P2"];

export interface Review {
	fingerprint: string;
	date: string;
	counts: Record<Severity, number>;
}

/** `clean`: a review of this version with no open P0–P2; `blocking`: one with some; `stale`: a review of another version. */
export type ReviewState = "missing" | "stale" | "blocking" | "clean";

// Only a well-formed receipt is outside the fingerprint: any other header line, `Approved:`/`Reviewed:` free text included, is plan text.
const APPROVED_LINE = /^Approved: (sha256:[0-9a-f]{16}) \((\d{4}-\d{2}-\d{2})\)\s*$/;
export const REVIEWED_LINE = /^Reviewed: (sha256:[0-9a-f]{16}) \((\d{4}-\d{2}-\d{2})\) P0 (\d+), P1 (\d+), P2 (\d+), P3 (\d+)\s*$/;
const isReceipt = (line: string) => APPROVED_LINE.test(line) || REVIEWED_LINE.test(line);

/** Every reason the document cannot run unattended; empty when it can. The runner's rules: the S7 ticket rules plus what only a runner needs. */
export function runnableProblems(text: string): string[] {
	const list = parseTicketList(text);
	const errors = validateForRun(list);
	for (const ticket of list.tickets) {
		const unfinished = ticket.status !== "done" && ticket.status !== "dropped";
		// The runner can only run commands: an observable-outcome check has no one to evaluate it.
		if (unfinished && ticket.done && !ticket.doneIsCommand) errors.push(`${ticket.id} done: is not a command`);
		// A reproduction (`! <cmd>`) proves only that the bug is there: some ticket after it must make <cmd> pass, or the run ends with the bug committed as a test.
		if (unfinished && ticket.expectFail) {
			const inner = expectFailInner(ticket.done ?? "")!;
			const fixed = list.tickets.some((other) => other.deps.includes(ticket.id) && other.status !== "dropped" && other.doneIsCommand && other.done?.trim() === inner);
			if (!fixed) errors.push(`${ticket.id} reproduces with \`${inner}\` but no ticket depends on it with that command passing`);
		}
	}
	// Every finished ticket writes one `## Log` line; failing at the first ticket would be too late.
	if (!text.split("\n").some((line) => line.trim() === "## Log")) errors.push("the document has no ## Log section");
	return [...new Set(errors)];
}

/** The ready gate: every check with the items it names. `ok` only when all pass. */
export function readyGate(text: string): ReadyGate {
	const specs = specLines(text);
	const tickets = parseTicketList(text).tickets;
	const live = tickets.filter((ticket) => ticket.status !== "dropped");

	const resolve: string[] = [];
	for (const ticket of tickets) {
		for (const spec of ticket.specs) if (spec !== "all" && !specs.has(spec)) resolve.push(`${ticket.id} links ${spec}, which is not under ## Specs`);
	}
	const checked = [...specs].filter(([, line]) => !/\bCheck:/.test(line)).map(([id]) => `${id} has no Check:`);
	const covered = [...specs.keys()].filter((id) => !live.some((ticket) => ticket.specs.includes("all") || ticket.specs.includes(id))).map((id) => `${id} has no ticket`);

	const checks: GateCheck[] = [
		{ name: "runnable", problems: runnableProblems(text) },
		{ name: "specs", problems: specs.size === 0 ? ["## Specs lists no S#"] : [] },
		{ name: "specs resolve", problems: resolve },
		{ name: "specs checked", problems: checked },
		{ name: "specs covered", problems: covered },
		{ name: "reviewed", problems: reviewProblems(text) },
	].map((check) => ({ ...check, ok: check.problems.length === 0 }) as GateCheck);
	return { ok: checks.every((check) => check.ok), checks, fingerprint: planFingerprint(text) };
}

/** Why the plan's review does not let it be ready; empty when this version has a review with no open P0–P2. */
function reviewProblems(text: string): string[] {
	const review = reviewOf(text);
	const state = reviewState(text);
	if (state === "missing") return ["no plan review of this version: ask the agent to run brigadev-plan-review on this plan"];
	if (state === "stale") return [`the plan review is of another version (${review!.fingerprint}): ask the agent to review this one`];
	if (state === "blocking") {
		const open = BLOCKING.filter((s) => review!.counts[s] > 0).map((s) => `${s} ${review!.counts[s]}`);
		return [`the review of this version has open findings (${open.join(", ")}): correct the plan, then review it again`];
	}
	return [];
}

/** Index of the first `#`/`##` section heading after the title, or the line count: the header is everything before it. */
function headerEnd(lines: string[]): number {
	const at = lines.findIndex((line, i) => i > 0 && /^#{1,2} /.test(line));
	return at === -1 ? lines.length : at;
}

/** The plan as hashed: lines above `## Log`, without the receipt header lines (well-formed `Approved:`, `Reviewed:`), ticket lines without their status tail, trailing spaces and blank lines trimmed. */
function canonicalPlan(text: string): string {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const log = lines.findIndex((line) => line.trim() === "## Log");
	const plan = log === -1 ? lines : lines.slice(0, log);
	const header = headerEnd(plan);
	const tasks = sectionRange(plan, "Tasks");
	const kept: string[] = [];
	plan.forEach((line, i) => {
		if (i < header && isReceipt(line.replace(/\r$/, ""))) return;
		const inTasks = tasks !== undefined && i >= tasks.start && i < tasks.end;
		kept.push((inTasks ? (ticketPlanText(line) ?? line) : line).trimEnd());
	});
	while (kept.length > 0 && kept[kept.length - 1] === "") kept.pop();
	return kept.join("\n");
}

/** `sha256:<first 16 hex>` of the canonical plan. */
export function planFingerprint(text: string): string {
	return `sha256:${createHash("sha256").update(canonicalPlan(text), "utf8").digest("hex").slice(0, 16)}`;
}

/** The header's `Approved:` receipt, or undefined. A line below the header never counts. */
export function approvalOf(text: string): Approval | undefined {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const header = headerEnd(lines);
	for (let i = 0; i < header; i += 1) {
		const match = APPROVED_LINE.exec(lines[i]);
		if (match) return { fingerprint: match[1], date: match[2] };
	}
	return undefined;
}

/** `current` when the receipt matches the plan as it is now, `stale` when the plan changed since, `missing` without one. */
export function approvalState(text: string): ApprovalState {
	const approval = approvalOf(text);
	if (!approval) return "missing";
	return approval.fingerprint === planFingerprint(text) ? "current" : "stale";
}

/** The header's `Reviewed:` receipt, or undefined (none, malformed, or below the header). */
export function reviewOf(text: string): Review | undefined {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const header = headerEnd(lines);
	for (let i = 0; i < header; i += 1) {
		const match = REVIEWED_LINE.exec(lines[i]);
		if (match) return { fingerprint: match[1], date: match[2], counts: { P0: Number(match[3]), P1: Number(match[4]), P2: Number(match[5]), P3: Number(match[6]) } };
	}
	return undefined;
}

export function reviewState(text: string): ReviewState {
	const review = reviewOf(text);
	if (!review) return "missing";
	if (review.fingerprint !== planFingerprint(text)) return "stale";
	return BLOCKING.some((s) => review.counts[s] > 0) ? "blocking" : "clean";
}

/** `line` in place of the first header line matching `receipt` (a well-formed one), else inserted after the last non-blank header line. */
export function setHeaderLine(text: string, receipt: RegExp, line: string): string {
	const lines = text.split("\n");
	const header = headerEnd(lines);
	const existing = lines.findIndex((l, i) => i < header && receipt.test(l.replace(/\r$/, "")));
	if (existing !== -1) lines[existing] = line;
	else {
		let at = header;
		while (at > 1 && lines[at - 1].trim() === "") at -= 1;
		lines.splice(at, 0, line);
	}
	return lines.join("\n");
}

/**
 * Write the receipt for the plan as it is: replace any `Approved:` header line, else insert one after the last non-blank
 * header line, and append a `## Log` line (naming `via`, where the user approved, when given). The caller runs the gate and asks the user first.
 */
export function approvePlan(text: string, date: string, via?: string): string {
	const fingerprint = planFingerprint(text);
	const approved = setHeaderLine(text, APPROVED_LINE, `Approved: ${fingerprint} (${date})`);
	return appendLogLine(approved, date, `approved plan ${fingerprint}${via ? ` (${via})` : ""}`);
}
