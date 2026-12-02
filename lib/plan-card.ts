// The approval card (one-gesture-approval S3): what the user reads before approving one exact version of a plan, built by code from
// the plan itself: the objective, each spec's first sentence, the decisions, the tickets, what each review found and what was corrected
// in between, and the non-blocking findings left. Pure: no I/O, no Pi imports.

import { planDecisions, planFingerprint } from "./plan-gate.ts";
import { reviewFindings } from "./plan-review.ts";
import { parseTicketList, sectionRange } from "./ticket-list.ts";

export const CARD_CHOICES = ["Approve", "Request changes", "Not now"] as const;
export type CardChoice = (typeof CARD_CHOICES)[number];

const MAX_SENTENCE = 200;
const SPEC = /^- (S\d+[a-z]?)(?:\s+(?:\([^)]*\)|\[[^\]]*\]))*:\s*(.*)$/;
const LOG_ITEM = /^- L\d+ \(\d{4}-\d{2}-\d{2}\):\s*(.*)$/;
const REVIEW_SUMMARY = /^plan review sha256:[0-9a-f]{16}: (P0 \d+, P1 \d+, P2 \d+, P3 \d+)/;
const REVIEW_FINDING = /^plan review sha256:[0-9a-f]{16} \S+ P[0-3] /;
const APPROVAL = /^approved plan sha256:/;
/**
 * Characters a terminal acts on or that change what it shows: C0 and C1 controls but tab and newline (ESC starts every escape
 * sequence), bidi controls (reorder a command), zero-width and BOM (hide text), line and paragraph separators, and lone surrogates.
 */
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]|[\ud800-\udfff]/gu;

/**
 * Text from a plan, safe to print to the user's terminal (the plan is agent-written, R1-001). Nothing is deleted: each unsafe character
 * becomes a visible marker (`\x1b`, `\u{202e}`), so the terminal receives no escape and the card never shows less than the plan says,
 * such as a shorter command than the one the runner will run.
 */
export function cleanText(text: string): string {
	return text.replace(UNSAFE, (ch) => {
		const code = ch.codePointAt(0)!;
		return code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u{${code.toString(16)}}`;
	});
}

/** The first sentence of `text` (a period, `!`, or `?` followed by a space or the end), at most MAX_SENTENCE chars. */
function firstSentence(text: string): string {
	const sentence = /^(.*?[.!?])(?=\s|$)/.exec(text.trim())?.[1] ?? text.trim();
	return sentence.length > MAX_SENTENCE ? `${sentence.slice(0, MAX_SENTENCE - 1)}…` : sentence;
}

function sectionLines(lines: string[], heading: string): string[] {
	const range = sectionRange(lines, heading);
	return range ? lines.slice(range.start, range.end) : [];
}

/** The plan's review rounds from `## Log`: each review's counts, and the Log lines written after it (the corrections) until the next. */
function reviewHistory(lines: string[]): string[] {
	const out: string[] = [];
	let round = 0;
	for (const line of sectionLines(lines, "Log")) {
		const item = LOG_ITEM.exec(line)?.[1];
		if (item === undefined) continue;
		const summary = REVIEW_SUMMARY.exec(item);
		if (summary) {
			round += 1;
			out.push(`  review ${round}: ${summary[1]}`);
		} else if (round > 0 && !REVIEW_FINDING.test(item) && !APPROVAL.test(item)) {
			out.push(`    - ${firstSentence(item)}`);
		}
	}
	return out;
}

/** The card's text for the plan `text` at `display` (its path as shown). */
export function planCard(text: string, display: string): string {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const title = lines.find((line) => line.startsWith("# "))?.slice(2).trim() || display;
	const headerEnd = lines.findIndex((line) => line.startsWith("## "));
	const objective = lines.slice(0, headerEnd === -1 ? lines.length : headerEnd).find((line) => line.startsWith("Objective:"));
	const out = [`Plan: ${title}`, `  ${display}`];
	if (objective) out.push(`  ${firstSentence(objective)}`);
	out.push(`  Version: ${planFingerprint(text)}`);

	const specs = sectionLines(lines, "Specs").flatMap((line) => {
		const match = SPEC.exec(line);
		return match ? [`  ${match[1]}: ${firstSentence(match[2].replace(/\s*Check:.*$/, ""))}`] : [];
	});
	out.push("", `Specs (${specs.length}):`, ...specs);

	const decisions = planDecisions(text);
	// An (allow) decision is policy for the unattended runner: shown whole, like the commands the tickets run.
	if (decisions.length)
		out.push("", `Decisions (${decisions.length}):`, ...decisions.map((d) => `  ${d.id}${d.qualifier ? ` (${d.qualifier})` : ""}: ${d.qualifier === "allow" ? d.text : firstSentence(d.text)}`));

	const tickets = parseTicketList(lines.join("\n")).tickets;
	const runs = (t: (typeof tickets)[number]) => (t.done && t.doneIsCommand ? ` · runs \`${t.done}\`` : t.done ? ` · done: ${t.done}` : "");
	out.push("", `Tickets (${tickets.length}):`, ...tickets.map((t) => `  ${t.id} ${t.title.trim()}${t.deps.length ? ` (after ${t.deps.join(", ")})` : ""}${runs(t)}`));

	const history = reviewHistory(lines);
	if (history.length) out.push("", "Review history:", ...history);

	const left = reviewFindings(text);
	if (left.length) out.push("", `Findings left (${left.length}, not blocking):`, ...left.map((f) => `  ${f.id} ${f.severity} ${f.location}: ${firstSentence(f.problem)}`));
	out.push("", "Specs show their first sentence; the whole plan is the file above.");
	return cleanText(out.join("\n"));
}
