// Test plans: a clean plan review receipt for the version as it is (plan-first-workflow S8), which the ready gate requires, without
// the Log lines a recorded review adds (tests count those).
import { planFingerprint, REVIEWED_PREFIX, setHeaderLine } from "../../lib/plan-gate.ts";

export function withReview(text: string, counts = "P0 0, P1 0, P2 0, P3 0"): string {
	return setHeaderLine(text, REVIEWED_PREFIX, `Reviewed: ${planFingerprint(text)} (2026-11-30) ${counts}`);
}
