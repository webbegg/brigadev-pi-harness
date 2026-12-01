// Reading a plan file with a size cap, shared by the plan view (lib/plan-docs.ts) and the plan review (lib/plan-review.ts): both
// run inside the agent's process, so a huge or growing file is never read whole.
import { closeSync, openSync, readSync } from "node:fs";

/** A larger document is listed without its text in the plan view, cannot be approved there, and is not reviewed. */
export const MAX_PLAN_BYTES = 512 * 1024;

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
