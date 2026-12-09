// Auto-approve of clean plans (S1): after a review with no open P0–P2, code either approves the plan, offers the user to turn
// auto-approve on, or leaves it for the user's /brigadev:ready. The session's choice is a session entry, read from the branch at
// decision time; the saved default is `plans.autoApprove` in brigadev.json. A plan with an `(allow)` decision always waits for the user.
import { planDecisions } from "./plan-gate.ts";
import type { BrigadevSettings } from "./runtime.ts";

/** The session entry holding this session's choice: `{ on: boolean }`, the latest one wins. */
export const PLAN_AUTO_ENTRY = "brigadev-plan-auto";

export type SessionAutoApprove = "on" | "off" | undefined;
export type AutoApproveDecision = "approve" | "offer" | "manual";

interface BranchEntry {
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
