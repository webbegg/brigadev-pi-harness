// The plan review (plan-first-workflow S8): a fresh, read-only `brigadev-plan-review` agent challenges one exact version of a plan,
// and deterministic code records its result. The agent never writes the receipt: the subagent launch reads the plan's fingerprint
// before the run, and when the run ends with a valid result and the plan still has that fingerprint, `recordReviewFile` writes
// `Reviewed: <fp> (<date>) P0 n, P1 n, P2 n, P3 n` in the header (counts by code) and the findings as `## Log` lines.
// Pi-free, so it can be tested without a session.

import { lstatSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { AgentDefinition } from "./agents.ts";
import type { LaunchRequest } from "./delegation.ts";
import { canonicalPath, expandHome } from "./paths.ts";
import { isPlanName, readPlanText } from "./plan-file.ts";
import { BLOCKING, formatProblems, planFingerprint, REVIEWED_LINE, reviewOf, SEVERITIES, type Severity, setHeaderLine } from "./plan-gate.ts";
import { repoDocsDir } from "./repo-docs.ts";
import { appendLogLine, sectionRange, writeFileAtomic } from "./ticket-list.ts";

export const PLAN_REVIEW_AGENT = "brigadev-plan-review";

export interface PlanFinding {
	id: string;
	severity: Severity;
	location: string;
	problem: string;
	impact: string;
	correction: string;
}

/** Longest text kept per finding field: a Log line stays one readable line. */
const MAX_FIELD = 600;
const FIELDS = ["id", "severity", "location", "problem", "impact", "correction"] as const;
const FINDING_LINE = /^- L\d+ \(\d{4}-\d{2}-\d{2}\): plan review (sha256:[0-9a-f]{16}) (\S+) (P[0-3]) (\S+): (.*?) Impact: (.*?) Fix: (.*)$/;
/** A review's summary line: its findings follow it. A finding's own text never matches (its line has the id after the fingerprint). */
const SUMMARY_LINE = /^- L\d+ \(\d{4}-\d{2}-\d{2}\): plan review (sha256:[0-9a-f]{16}): P0 (\d+), P1 (\d+), P2 (\d+), P3 \d+(?: \(run [^)]*\))?$/;

/** Reviews in a row with open P0–P2 findings after which the agent stops correcting the plan alone and asks the user (one-gesture S1). */
export const MAX_BLOCKING_REVIEWS = 3;
const nonEmpty = (value: unknown) => typeof value === "string" && value.trim() !== "";

/**
 * The reviewer's result, or undefined when it is not one: an unknown severity, an empty field, or no `reviewed` (what it read) is
 * rejected, never read as clean. The schema says the same on the child's side; this does not rely on it.
 */
export function parseReviewResult(structured: unknown): { findings: PlanFinding[] } | undefined {
	if (!structured || typeof structured !== "object") return undefined;
	const { findings, reviewed } = structured as { findings?: unknown; reviewed?: unknown };
	if (!Array.isArray(findings) || !nonEmpty(reviewed)) return undefined;
	for (const finding of findings) {
		if (!finding || typeof finding !== "object") return undefined;
		const record = finding as Record<string, unknown>;
		if (FIELDS.some((field) => !nonEmpty(record[field]))) return undefined;
		if (!(SEVERITIES as readonly string[]).includes(record.severity as string)) return undefined;
	}
	return { findings: findings.map((f) => Object.fromEntries(FIELDS.map((field) => [field, (f as Record<string, string>)[field]])) as unknown as PlanFinding) };
}

const oneLine = (text: string) => {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > MAX_FIELD ? `${flat.slice(0, MAX_FIELD - 1)}…` : flat;
};

export const countsLine = (counts: Record<Severity, number>) => SEVERITIES.map((s) => `${s} ${counts[s]}`).join(", ");

/**
 * The plan with the review of version `fingerprint` recorded: the `Reviewed:` receipt (replacing an earlier one) and `## Log` lines, a
 * summary and one per finding. Throws when the plan is not that version: a review is a receipt for the text it read.
 */
export function recordPlanReview(text: string, date: string, fingerprint: string, findings: readonly PlanFinding[], runId?: string): string {
	if (planFingerprint(text) !== fingerprint) throw new Error(`the plan is another version than the reviewed ${fingerprint}`);
	const counts = Object.fromEntries(SEVERITIES.map((s) => [s, findings.filter((f) => f.severity === s).length])) as Record<Severity, number>;
	let out = setHeaderLine(text, REVIEWED_LINE, `Reviewed: ${fingerprint} (${date}) ${countsLine(counts)}`);
	out = appendLogLine(out, date, `plan review ${fingerprint}: ${countsLine(counts)}${runId ? ` (run ${oneLine(runId).replace(/[()]/g, "")})` : ""}`);
	// Ids are unique within a review: an odd or repeated one gets the next free F<n>.
	const used = new Set<string>();
	const nextFree = () => {
		let n = 1;
		while (used.has(`F${n}`) || findings.some((f) => f.id === `F${n}`)) n += 1;
		return `F${n}`;
	};
	findings.forEach((finding) => {
		const id = /^[A-Za-z0-9-]{1,12}$/.test(finding.id) && !used.has(finding.id) ? finding.id : nextFree();
		used.add(id);
		const location = oneLine(finding.location).replace(/\s+/g, "").slice(0, 40) || "plan";
		out = appendLogLine(out, date, `plan review ${fingerprint} ${id} ${finding.severity} ${location}: ${oneLine(finding.problem)} Impact: ${oneLine(finding.impact)} Fix: ${oneLine(finding.correction)}`);
	});
	return out;
}

/** The findings of the plan's current review (its `Reviewed:` fingerprint is this version), read from `## Log`; [] when there is none. */
export function reviewFindings(text: string): PlanFinding[] {
	const review = reviewOf(text);
	if (!review || review.fingerprint !== planFingerprint(text)) return [];
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const log = sectionRange(lines, "Log");
	if (!log) return [];
	// A review of the same version recorded twice: only the last one's lines.
	let found: PlanFinding[] = [];
	for (let i = log.start; i < log.end; i += 1) {
		if (SUMMARY_LINE.exec(lines[i])?.[1] === review.fingerprint) found = [];
		const match = FINDING_LINE.exec(lines[i]);
		if (match?.[1] === review.fingerprint) found.push({ id: match[2], severity: match[3] as Severity, location: match[4], problem: match[5], impact: match[6], correction: match[7] });
	}
	return found;
}

/** How many of the plan's last recorded reviews, in a row, had open P0–P2 findings (a review with none ends the count). */
export function blockingStreak(text: string): number {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const log = sectionRange(lines, "Log");
	if (!log) return 0;
	let streak = 0;
	for (let i = log.start; i < log.end; i += 1) {
		const match = SUMMARY_LINE.exec(lines[i]);
		if (match) streak = Number(match[2]) + Number(match[3]) + Number(match[4]) > 0 ? streak + 1 : 0;
	}
	return streak;
}

/**
 * What the agent does after a recorded review (one-gesture S1): it corrects and reviews again on its own, asks only for a product
 * decision or after MAX_BLOCKING_REVIEWS blocking reviews in a row, and never approves: on a clean review it tells the user how to approve.
 */
export function nextStepAfterReview(blocking: number, streak: number, gateProblems: readonly string[] = []): string {
	// A clean review of a plan that fails the gate's format checks (only a status tail can, after the launch's check) is not ready.
	if (blocking === 0 && gateProblems.length > 0)
		return `no blocking findings, but the ready gate's format checks still fail (${gateProblems.join("; ")}): fix them in the plan, then run the plan review again; do not tell the user the plan is ready`;
	if (blocking === 0) return "no blocking findings: end your turn and tell the user the plan is ready for their approval with /brigadev:ready <doc>. Never approve it yourself";
	if (streak >= MAX_BLOCKING_REVIEWS)
		return `open P0–P2 findings block ready, after ${streak} blocking reviews in a row: stop correcting alone and ask the user how to proceed, showing each open finding`;
	return "open P0–P2 findings block ready: correct each one in the plan now, without asking the user, and log why per finding; a finding that needs a product decision becomes `- Dn (open): <question>` and is the only thing you ask. Then run the plan review again";
}

export type RecordOutcome = { recorded: true; receipt: string; blocking: number; streak: number; gateProblems: string[] } | { recorded: false; reason: string };

/**
 * Record a finished review run into the plan at `path`, when the result is valid and the plan still has the fingerprint it had at the
 * launch (`launched`); otherwise write nothing and say why.
 */
export function recordReviewFile(path: string, launched: string, structured: unknown, date: string, runId?: string): RecordOutcome {
	const result = parseReviewResult(structured);
	if (!result) return { recorded: false, reason: "the reviewer returned no valid result (findings with a P0–P3 severity)" };
	let text: string | undefined;
	try {
		if (!lstatSync(path).isFile()) return { recorded: false, reason: `${path} is not a regular file` };
		text = readPlanText(path);
	} catch {
		return { recorded: false, reason: `cannot read ${path}` };
	}
	if (text === undefined) return { recorded: false, reason: `${path} is too large` };
	if (planFingerprint(text) !== launched) return { recorded: false, reason: `the plan changed during the review (reviewed ${launched}, now ${planFingerprint(text)}): review this version` };
	const out = recordPlanReview(text, date, launched, result.findings, runId);
	writeFileAtomic(path, out);
	const review = reviewOf(out)!;
	return { recorded: true, receipt: out.split("\n").find((line) => REVIEWED_LINE.test(line.replace(/\r$/, "")))!.replace(/\r$/, ""), blocking: BLOCKING.reduce((sum, s) => sum + review.counts[s], 0), streak: blockingStreak(out), gateProblems: formatProblems(out) };
}

export interface PreparedReview {
	request: LaunchRequest;
	docPath: string;
	fingerprint: string;
}

/**
 * A plan review launch as code runs it: the packaged agent only (an override's instructions are not the reviewer a receipt vouches for),
 * a `featureDoc` that is a plan file in the repo docs `tasks/` (code writes into it, so never any other file), its fingerprint now,
 * and the task written by code: the parent's task, reason, skills, and featureDoc section are dropped, so nothing of the author's
 * reaches the reviewer but the plan itself. The doc is named as `/brigadev:ready` names it: a path (`~/` or
 * from `cwd`) or a bare file name in `tasks/`.
 */
export function preparePlanReview(request: LaunchRequest, agent: AgentDefinition | undefined, cwd: string, tasksDir: string = join(repoDocsDir(cwd), "tasks")): PreparedReview | { problem: string } {
	if (agent && agent.source !== "package") return { problem: `${PLAN_REVIEW_AGENT} must be the packaged agent: its result becomes the plan's Reviewed: receipt, so a ${agent.source} override (${agent.filePath}) cannot run it` };
	const asked = request.featureDoc?.trim();
	if (!asked) return { problem: `${PLAN_REVIEW_AGENT} needs featureDoc: the plan to review` };
	const docPath = /[\\/]/.test(asked) || asked.startsWith("~") ? resolve(cwd, expandHome(asked)) : join(tasksDir, asked);
	if (!isPlanName(basename(docPath)) || canonicalPath(dirname(docPath)) !== canonicalPath(tasksDir)) {
		return { problem: `${PLAN_REVIEW_AGENT} reviews only a plan in the repo docs tasks/ folder (${tasksDir}), named <name>.md: got ${JSON.stringify(asked)}` };
	}
	let text: string | undefined;
	try {
		text = lstatSync(docPath).isFile() ? readPlanText(docPath) : undefined;
	} catch {
		text = undefined;
	}
	if (text === undefined) return { problem: `${PLAN_REVIEW_AGENT}: ${docPath} is not a readable plan file (a regular file of at most 512 KB)` };
	if (!sectionRange(text.replace(/\r\n/g, "\n").split("\n"), "Log")) return { problem: `${PLAN_REVIEW_AGENT}: ${docPath} has no ## Log section, where the review is recorded` };
	// The gate's format checks first: a plan the gate refuses would pass its review and fail `/brigadev:ready`, and its fix would cost a new review.
	const format = formatProblems(text);
	if (format.length > 0) return { problem: `${PLAN_REVIEW_AGENT}: ${docPath} fails the ready gate's format checks, so no review was run: ${format.join("; ")}. ${FORMAT_REMINDER} Fix them, then run the plan review again` };
	const fingerprint = planFingerprint(text);
	return { request: { agent: request.agent, task: planReviewTask(docPath, fingerprint), reason: "plan review before approval" }, docPath, fingerprint };
}

const FORMAT_REMINDER = "A task line reads `- T1 [S1] inline: <title> deps: none done: `<cmd>` — pending` (deps as task IDs, no ranges), and a spec's `Check:` is on its own `- S#:` line.";

/** The reviewer's whole task, written by code: the document and the version only, so the author cannot suggest a verdict. */
export function planReviewTask(docPath: string, fingerprint: string): string {
	return [
		`Review the plan \`${docPath}\`, version ${fingerprint}: read it whole, from the top through \`## Log\`.`,
		"Apply the spec, plan, and coverage lenses of your instructions, and check the plan's claims against the repository.",
		"Earlier reviews are in `## Log` (`plan review sha256:…` lines): reuse a finding's id when it is the same issue.",
	].join("\n");
}
