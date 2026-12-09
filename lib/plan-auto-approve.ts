// Auto-approve of clean plans (S1): after a review with no open P0–P2, code either approves the plan, offers the user to turn
// auto-approve on, or leaves it for the user's /brigadev:ready. The session's choice is a session entry, read from the branch at
// decision time; the saved default is `plans.autoApprove` in brigadev.json. A plan with an `(allow)` decision always waits for the user.
import { approvalState, approvePlan, planDecisions, planFingerprint, readyGate } from "./plan-gate.ts";
import { readPlanText } from "./plan-file.ts";
import { cleanText } from "./plan-summary.ts";
import { nextStepAfterReview } from "./plan-review.ts";
import type { BrigadevSettings } from "./runtime.ts";
import { writeFileAtomic } from "./ticket-list.ts";

/** The session entry holding this session's choice: `{ on: boolean }`, the latest one wins. */
export const PLAN_AUTO_ENTRY = "brigadev-plan-auto";

export type SessionAutoApprove = "on" | "off" | undefined;
export type AutoApproveDecision = "approve" | "offer" | "manual";

/** The part of a Pi session entry the decision reads. */
export interface BranchEntry {
	type: string;
	customType?: string;
	data?: unknown;
}

/** This session's choice: the latest `brigadev-plan-auto` entry with a boolean `on`, or undefined without one. */
export function sessionAutoApprove(entries: readonly BranchEntry[]): SessionAutoApprove {
	let choice: SessionAutoApprove;
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== PLAN_AUTO_ENTRY) continue;
		const on = (entry.data as { on?: unknown } | undefined)?.on;
		if (typeof on === "boolean") choice = on ? "on" : "off";
	}
	return choice;
}

/** The saved default: `plans.autoApprove` when it is a boolean, else undefined (never set). */
export function savedAutoApprove(settings: BrigadevSettings): boolean | undefined {
	const plans = settings.plans as unknown;
	const value = plans && typeof plans === "object" ? (plans as { autoApprove?: unknown }).autoApprove : undefined;
	return typeof value === "boolean" ? value : undefined;
}

/** True when the plan has an `(allow)` decision: a command the runner may run although the guard would ask. */
export function hasAllowDecision(text: string): boolean {
	return planDecisions(text).some((decision) => decision.qualifier === "allow");
}

/**
 * What follows a clean review: `manual` for a plan with an `(allow)` decision or when the session said no (or the user saved
 * "never"), `approve` when the session said yes or the user saved "always", and `offer` when nothing was chosen yet.
 */
export function autoApproveDecision(input: { session: SessionAutoApprove; saved: boolean | undefined; text: string }): AutoApproveDecision {
	if (hasAllowDecision(input.text)) return "manual";
	if (input.session === "off") return "manual";
	if (input.session === "on") return "approve";
	if (input.saved === true) return "approve";
	if (input.saved === false) return "manual";
	return "offer";
}

export const OFFER_OPTIONS = ["This session", "Always", "No"] as const;

/** The offer's title, with its body after a blank line (`ctx.ui.select` takes no body). */
export function offerTitle(shown: string): string {
	return cleanText(
		`Auto-approve clean plans?\n\n${shown} passed its review with no blocking findings. With auto-approve on, a clean plan is approved by code and built here in this session, and its approval also lets brigadev-runner run it unattended. Plans with (allow) decisions still wait for your /brigadev:ready. /brigadev:autoapprove changes this later.`,
	);
}

const APPROVED_NOTE =
	"the plan was approved automatically (auto-approve is on for this session): build it now in this session, starting with its first unfinished task. The user turns this off with /brigadev:autoapprove off";
const ALLOW_NOTE = "; its (allow) decisions always need the user's /brigadev:ready, even with auto-approve on";

/** What code may read and change around the decision: the session branch and its entries, the saved default, and the offer. */
export interface AfterReviewIo {
	entries(): readonly BranchEntry[];
	saved(): boolean | undefined;
	/** The offer dialog; absent without a UI. Resolves undefined when dismissed. */
	select?: (title: string, options: string[]) => Promise<string | undefined>;
	/** Appends this session's choice (a `brigadev-plan-auto` entry). */
	append(on: boolean): void;
	/** Saves `plans.autoApprove` in brigadev.json. */
	saveDefault(on: boolean): void;
	date(): string;
}

/** The plan at `path` when it is still the reviewed version and passes the ready gate; undefined otherwise. */
function readyPlan(path: string, fingerprint: string): string | undefined {
	let text: string | undefined;
	try {
		text = readPlanText(path);
	} catch {
		return undefined;
	}
	if (text === undefined || planFingerprint(text) !== fingerprint || !readyGate(text).ok) return undefined;
	return text;
}

/**
 * After a clean review of version `fingerprint` of the plan at `path` (S2, S3): approve it (writing the `Approved:` receipt with an
 * `auto-approve` Log line), offer auto-approve first when nothing was chosen, or leave it to the user. Returns the next step for the
 * agent. Nothing is written unless the plan is still the reviewed version and passes the ready gate, before the offer and again after it.
 * The caller runs one at a time: the decision reads the session's choice, which an earlier offer may just have appended.
 */
export async function afterCleanReview(path: string, shown: string, fingerprint: string, io: AfterReviewIo): Promise<string> {
	const manual = nextStepAfterReview(0, 0);
	const text = readyPlan(path, fingerprint);
	if (text === undefined) return manual;
	const decision = autoApproveDecision({ session: sessionAutoApprove(io.entries()), saved: io.saved(), text });
	if (decision === "manual") return hasAllowDecision(text) ? `${manual}${ALLOW_NOTE}` : manual;
	if (decision === "offer") {
		if (!io.select) return manual;
		let answer: string | undefined;
		try {
			answer = await io.select(offerTitle(shown), [...OFFER_OPTIONS]);
		} catch {
			return manual;
		}
		if (answer === "No") io.append(false);
		if (answer !== "This session" && answer !== "Always") return manual;
		if (answer === "Always") io.saveDefault(true);
		io.append(true);
	}
	// Read again: the plan may have changed while the offer was open.
	const now = readyPlan(path, fingerprint);
	if (now === undefined) return manual;
	if (approvalState(now) !== "current") writeFileAtomic(path, approvePlan(now, io.date(), "auto-approve"));
	return APPROVED_NOTE;
}
