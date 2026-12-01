// The worker conversation's instructions: the runner's own worker prompt, `runner/agents/worker.md` (via lib/agents.ts), plus the ticket. Not the
// interactive `assets/agents/brigadev-worker.md`: that one reports to a parent, never commits, and stops with `interaction_required`, which the
// runner contradicts (plan-first S9).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseAgent, type FrontmatterParser } from "../../lib/agents.ts";
import { expectFailInner } from "../../lib/ticket-list.ts";
import type { AnsweredDecision } from "./decision.ts";

export const WORKER_AGENT_PATH = fileURLToPath(new URL("../agents/worker.md", import.meta.url));

/** Minimal `---` frontmatter reader: `key: value` lines, surrounding quotes removed. */
export const parseFrontmatter: FrontmatterParser = (content) => {
	const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content);
	if (!match) return { frontmatter: {}, body: content };
	const frontmatter: Record<string, unknown> = {};
	for (const line of match[1].split(/\r?\n/)) {
		const pair = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
		if (!pair) continue;
		const value = pair[2].trim();
		if (value === "true" || value === "false") frontmatter[pair[1]] = value === "true";
		else frontmatter[pair[1]] = /^(["']).*\1$/.test(value) ? value.slice(1, -1) : value;
	}
	return { frontmatter, body: match[2] };
};

export interface Worker {
	systemPrompt: string;
	tools: string[];
}

export function loadWorker(path = WORKER_AGENT_PATH): Worker {
	const agent = parseAgent(readFileSync(path, "utf8"), path, "package", parseFrontmatter);
	if (!agent) throw new Error(`${path} is not a valid agent definition`);
	return { systemPrompt: agent.systemPrompt.trim(), tools: agent.tools ?? [] };
}

export interface TicketBrief {
	ticketId: string;
	title: string;
	specs: string[];
	done: string;
	docPath: string;
	attempt: number;
	maxAttempts: number;
	/** What to do, when the ticket has no line in the doc (a PR loop fix ticket): the failure to fix, or the verifier's blockers. */
	spec?: string;
	/** The previous attempt's failure, with the tail of the check output. */
	failure?: string;
	/** A decision this ticket parked on, with the user's answer: the rerun's brief. */
	decision?: AnsweredDecision;
	/** The approved plan's `(allow)` commands (plan-first S10): the guard lets exactly these run. */
	allowed?: string[];
	/** Locked acceptance test files (plan-first S10): changing one fails the ticket's integrity check. */
	locked?: string[];
	/** An acceptance ticket (plan-first S10): its committed files are locked when it finishes. */
	acceptance?: boolean;
}

/** An acceptance ticket's job: the spec's tests, committed failing, before any implementation; what it commits is locked. */
function acceptanceSection(inner: string): string[] {
	return [
		"## Acceptance tests only",
		`This ticket writes the acceptance tests of its linked specs before they are implemented: \`${inner}\` must fail (so the done command \`! ${inner}\` exits 0) because the behavior is missing, not for a typo, a missing file, or a broken import.`,
		"Do not implement the behavior: later tickets do. Commit only the tests and what they need to run: every file your commits change is locked when this ticket finishes, and later tickets cannot change it.",
	];
}

/** What the approved plan settled for this run: commands it allows, files it locks. */
function policySection(brief: TicketBrief): string[] {
	const lines: string[] = [];
	if (brief.allowed && brief.allowed.length > 0) {
		lines.push("## Commands the approved plan allows", "The guard runs exactly these although it would otherwise stop for a person (the plan's `(allow)` decisions). Any other form of them is still denied.");
		for (const command of brief.allowed) lines.push(`- \`${command}\``);
	}
	if (brief.locked && brief.locked.length > 0) {
		if (lines.length > 0) lines.push("");
		lines.push("## Locked acceptance tests", "These files are the plan's acceptance tests. Do not change, move, or delete them, committed or not: a change fails this ticket's integrity check and stops the run for a person. If one is wrong, say so with `ask_user_choice`.");
		for (const path of brief.locked.slice(0, 50)) lines.push(`- ${path}`);
		if (brief.locked.length > 50) lines.push(`- (+${brief.locked.length - 50} more)`);
	}
	return lines;
}

/** The `## Decision` section of a rerun: the question, the numbered options, the user's answer, and an approved command. */
export function decisionSection(decision: AnsweredDecision): string[] {
	const lines = ["## Decision from the user", "A previous run of this ticket asked a question and parked; the user answered. Follow the answer; do not ask it again.", `- question: ${decision.question}`, "- options:"];
	decision.options.forEach((option, index) => lines.push(`  ${index + 1}. ${option.label}${option.description ? ` — ${option.description}` : ""}${decision.recommended === index + 1 ? " (recommended)" : ""}`));
	lines.push(`- answer: ${decision.answer}`);
	if (decision.command !== null && decision.approved) {
		lines.push(`- approved command: \`${decision.command}\` — the user approved running exactly this command, once, in this run. Any other command, or a second run of this one, is still denied.`);
	}
	return lines;
}

/** A reproduce ticket's job (`done: `! <cmd>``): the RED half of a bug fix. A later ticket that depends on it makes <cmd> pass. */
function reproduceSection(inner: string): string[] {
	return [
		"## Reproduce only",
		`This ticket reproduces a bug. Your job is a test that fails because of the bug, committed: \`${inner}\` must fail (so the done command \`! ${inner}\` exits 0) for the bug's reason, not for a typo, a missing file, or a broken import.`,
		"Do not fix the bug: a later ticket that depends on this one fixes it and makes the test pass. Commit only the test (and what it needs to run).",
	];
}

/** System instructions: the worker prompt, what differs when the runner drives it, and the ticket. */
export function workerInstructions(worker: Worker, brief: TicketBrief): string {
	const lines = [
		worker.systemPrompt,
		"",
		"## Ticket",
		`- id: ${brief.ticketId}`,
		`- title: ${brief.title || "(none)"}`,
		`- linked specs: ${brief.specs.length > 0 ? brief.specs.join(", ") : "none"}`,
		`- done command: \`${brief.done}\``,
		`- feature document: ${brief.docPath}`,
		`- attempt: ${brief.attempt} of ${brief.maxAttempts}`,
	];
	const inner = expectFailInner(brief.done);
	if (inner !== undefined) lines.push("", ...(brief.acceptance ? acceptanceSection(inner) : reproduceSection(inner)));
	if (brief.spec) lines.push("", "## Spec", brief.spec);
	if (brief.decision) lines.push("", ...decisionSection(brief.decision));
	const policy = policySection(brief);
	if (policy.length > 0) lines.push("", ...policy);
	if (brief.failure) lines.push("", "## Previous attempt failed", brief.failure);
	return lines.join("\n");
}

/** The input that starts the worker's run. */
export function workerInput(brief: TicketBrief): string {
	const inner = expectFailInner(brief.done);
	const finished = inner !== undefined ? `\`${inner}\` fails because of the bug and your failing test is committed; do not fix the bug` : `\`${brief.done}\` exits 0 and your work is committed`;
	return `Implement ticket ${brief.ticketId}${brief.title ? `: ${brief.title}` : ""}. It is finished when ${finished}.`;
}
