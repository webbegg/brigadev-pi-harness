// What the runner requires of a feature document. The rules live in `lib/plan-gate.ts`, so the `/brigadev:ready` gate checks
// exactly what the runner will.
import { approvalState, readyGate, runnableProblems } from "../../lib/plan-gate.ts";

/** Every reason the document's ticket list cannot run unattended here; empty when it can. The loop checks this at its first pick. */
export function validateDoc(text: string): string[] {
	return runnableProblems(text);
}

/** What `start` requires (plan-first-workflow S4): the whole ready gate plus a current approval. Empty when it may start. */
export function startProblems(text: string, docPath: string): string[] {
	const problems = readyGate(text).checks.flatMap((check) => check.problems);
	const state = approvalState(text);
	const approve = `run \`/brigadev:ready ${docPath}\` in pi to approve this version`;
	if (state === "missing") problems.push(`the plan is not approved: ${approve}`);
	if (state === "stale") problems.push(`the plan's approval is stale (the plan changed since): ${approve}`);
	// Approved, yet failing (a ticket dropped after the approval: statuses are not part of it): fixing the plan needs a new approval.
	if (state === "current" && problems.length > 0) problems.push(`fix the plan, then ${approve}`);
	return problems;
}
