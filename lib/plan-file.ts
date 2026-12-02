// Plan files: their names in the repo docs `tasks/`, and reading one with a size cap, shared by the approval writer (lib/plan-docs.ts)
// and the plan review (lib/plan-review.ts): both run inside the agent's process, so a huge or growing file is never read whole.
import { closeSync, openSync, readSync } from "node:fs";

/** A larger document is not approved by file name (`approvePlanFile`) and is not reviewed. */
export const MAX_PLAN_BYTES = 512 * 1024;

/** A plan is named by its file name in the repo docs `tasks/`: no path, so a name can only ever point at a file in that folder. */
export const isPlanName = (name: unknown): name is string => typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,150}\.md$/.test(name);
/** A plan fingerprint as the ready gate writes it (`sha256:<16 hex>`). */
export const isFingerprint = (value: unknown): value is string => typeof value === "string" && /^sha256:[0-9a-f]{16}$/.test(value);

/** The file's text, or undefined when it is over MAX_PLAN_BYTES: never more than that is read, even if it grew since its stat. Throws when it cannot be read. */
export function readPlanText(path: string): string | undefined {
	const fd = openSync(path, "r");
	try {
		const buffer = Buffer.alloc(MAX_PLAN_BYTES + 1);
		let length = 0;
		while (length < buffer.length) {
			const read = readSync(fd, buffer, length, buffer.length - length, null);
			if (read === 0) break;
			length += read;
		}
		return length > MAX_PLAN_BYTES ? undefined : buffer.toString("utf8", 0, length);
	} finally {
		closeSync(fd);
	}
}
