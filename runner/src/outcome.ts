// S12: the outcome category of each thing the runner records, so a retro or an eval can count runs by how they ended. One pure mapping, the user's:
//   success  the work is done (a ticket done, the PR merged)
//   flawed   the agent's work failed (a ticket blocked after its attempts, two in a row, fix attempts used with failures or verify blockers left, no verdict)
//   blocked  the environment stopped it (the cost cap, a refused push, an expired CI wait, a missing credential or command, a containment or integrity
//            change, a base sync conflict, a git or gh error)
//   manual   a person is the next step (a decision or a command approval, the merge approval waiting or expired, a user pause, the doc edited by the user, a closed PR)
// The runner appends ` [outcome: <word>]` to the `## Log` lines that record an outcome and to the needs-you notes it writes, and `status` shows it.
import type { PauseKind } from "./tasks.ts";

export type Outcome = "success" | "flawed" | "blocked" | "manual";

const TABLE = {
	"ticket-done": "success",
	merged: "success",
	"ticket-failed": "flawed",
	"failures-pause": "flawed",
	"fix-budget-used": "flawed",
	"no-verdict": "flawed",
	"cost-cap": "blocked",
	"push-refused": "blocked",
	"ci-expired": "blocked",
	"missing-command": "blocked",
	integrity: "blocked",
	"sync-conflict": "blocked",
	environment: "blocked",
	decision: "manual",
	"decision-expired": "manual",
	"merge-waiting": "manual",
	"merge-expired": "manual",
	"user-pause": "manual",
	"doc-edited": "manual",
	"pr-closed": "manual",
} as const satisfies Record<string, Outcome>;

/** What happened, as the runner tells it apart. */
export type OutcomeEvent = keyof typeof TABLE;
export const OUTCOME_EVENTS = Object.keys(TABLE) as OutcomeEvent[];

export const outcomeOf = (event: OutcomeEvent): Outcome => TABLE[event];

/** ` [outcome: <word>]`, appended to a Log line or a needs-you reason. */
export const outcomeTag = (event: OutcomeEvent): string => ` [outcome: ${outcomeOf(event)}]`;
export const tagOf = (outcome: Outcome): string => ` [outcome: ${outcome}]`;

const PAUSES: Record<PauseKind, OutcomeEvent> = { user: "user-pause", conflict: "doc-edited", failures: "failures-pause", integrity: "integrity", cost: "cost-cap" };

/** The category of a ticket loop pause. */
export const pauseOutcome = (kind: PauseKind): Outcome => outcomeOf(PAUSES[kind]);
