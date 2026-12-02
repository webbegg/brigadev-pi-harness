// What `/brigadev:ready` shows before its one confirm (grill-planning S3): one line naming the exact version (title, path, fingerprint,
// spec and ticket counts, the review's counts), plus each `(allow)` decision whole, since the unattended runner runs those commands
// without asking. Everything is printed to the user's terminal from an agent-written plan, so it goes through cleanText. Pure: no I/O.

import { planDecisions, planFingerprint, reviewOf } from "./plan-gate.ts";
import { countsLine } from "./plan-review.ts";
import { parseTicketList, sectionRange } from "./ticket-list.ts";

const SPEC = /^- S\d+[a-z]?(?:\s+(?:\([^)]*\)|\[[^\]]*\]))*:/;
/**
 * Characters a terminal acts on or that change what it shows: C0 and C1 controls but tab and newline (ESC starts every escape
 * sequence), bidi controls (reorder a command), zero-width and BOM (hide text), line and paragraph separators, and lone surrogates.
 */
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]|[\ud800-\udfff]/gu;

/**
 * Text from a plan, safe to print to the user's terminal (the plan is agent-written). Nothing is deleted: each unsafe character becomes
 * a visible marker (`\x1b`, `\u{202e}`), so the terminal receives no escape and the summary never shows less than the plan says, such
 * as a shorter command than the one the runner will run.
 */
export function cleanText(text: string): string {
	return text.replace(UNSAFE, (ch) => {
		const code = ch.codePointAt(0)!;
		return code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u{${code.toString(16)}}`;
	});
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** The summary of the plan `text` at `display` (its path as shown). */
export function planSummary(text: string, display: string): string {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const title = lines.find((line) => line.startsWith("# "))?.slice(2).trim() || display;
	const specsAt = sectionRange(lines, "Specs");
	const specs = specsAt ? lines.slice(specsAt.start, specsAt.end).filter((line) => SPEC.test(line)).length : 0;
	const tickets = parseTicketList(lines.join("\n")).tickets.length;
	const review = reviewOf(text);
	const out = [
		`Plan: ${title} · ${display} · ${planFingerprint(text)} · ${count(specs, "spec")}, ${count(tickets, "ticket")} · ${review ? `review ${countsLine(review.counts)}` : "no review"}`,
	];
	const allows = planDecisions(text).filter((d) => d.qualifier === "allow");
	if (allows.length) out.push("Allows (the runner runs these without asking):", ...allows.map((d) => `  ${d.id}: ${d.text}`));
	return cleanText(out.join("\n"));
}
