// Plan documents in the repo docs `tasks/` folder: how a path is shown, and the receipt's date.
// Pi-free, so it can be tested without a session.

import { homedir } from "node:os";
import { sep } from "node:path";

/** `path` with the home folder written `~`. */
export function displayPath(path: string, home: string = homedir()): string {
	return home && (path === home || path.startsWith(home + sep)) ? `~${path.slice(home.length)}` : path;
}

/** Today as YYYY-MM-DD in local time: the receipt's date. */
export function localDate(now: Date = new Date()): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
