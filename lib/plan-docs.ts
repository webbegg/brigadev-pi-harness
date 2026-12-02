// Plan documents in the repo docs `tasks/` folder: how a path is shown, the receipt's date, and approval by file name.
//
// `approvePlanFile` is deterministic code, never the agent: its caller passes the doc's file name and the fingerprint the user was shown,
// and the receipt is written only when the plan still has that fingerprint and passes the gate (the same receipt `/brigadev:ready` writes).
// It has no caller since the web plan UI was removed (grill-planning D4); the grill's Approve phase will call it.
// Pi-free, so it can be tested without a session.

import { lstatSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { isFingerprint, isPlanName, MAX_PLAN_BYTES, readPlanText } from "./plan-file.ts";
import { approvalState, approvePlan, readyGate } from "./plan-gate.ts";
import { writeFileAtomic } from "./ticket-list.ts";

export { isFingerprint, isPlanName, MAX_PLAN_BYTES };

/** `path` with the home folder written `~`. */
export function displayPath(path: string, home: string = homedir()): string {
	return home && (path === home || path.startsWith(home + sep)) ? `~${path.slice(home.length)}` : path;
}

interface PlanFile {
	id: string;
	path: string;
	mtime: number;
	size: number;
	ino: number;
}

/** A regular file's stamp, or undefined (gone, a symlink, not a file): a link in tasks/ is not a plan, so nothing outside the folder is read or replaced. */
function planFile(tasksDir: string, id: string): PlanFile | undefined {
	const path = join(tasksDir, id);
	try {
		const stats = lstatSync(path);
		return stats.isFile() ? { id, path, mtime: stats.mtimeMs, size: stats.size, ino: stats.ino } : undefined;
	} catch {
		return undefined;
	}
}

const stampOf = (plan: PlanFile) => `${plan.mtime}:${plan.size}:${plan.ino}`;

/** Today as YYYY-MM-DD in local time: the receipt's date. */
export function localDate(now: Date = new Date()): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** An approval that does not apply (the plan changed, fails the gate, is already approved): the caller is told why. */
export class PlanRefused extends Error {}

/**
 * Approve plan `id` in `tasksDir` as the user was shown it (`fingerprint`): writes the receipt and a `## Log` line, atomically.
 * Refuses (PlanRefused) when the name is not a plan listed in the folder as it is spelled (a case-insensitive filesystem would match
 * another spelling), is a symlink or not a file, is over MAX_PLAN_BYTES, cannot be read, does not have the fingerprint
 * shown (it changed since), fails the gate, is already approved as it is, or changed while this ran.
 */
export function approvePlanFile(tasksDir: string, id: string, fingerprint: string, date: string, hooks: { afterRead?: () => void } = {}): { path: string; fingerprint: string } {
	if (!isPlanName(id) || !isFingerprint(fingerprint)) throw new PlanRefused("not a plan in the tasks folder");
	let listed = false;
	try {
		listed = readdirSync(tasksDir).includes(id);
	} catch {
		// no folder: not listed
	}
	const before = listed ? planFile(tasksDir, id) : undefined;
	if (!before) throw new PlanRefused(`${id} is not a plan file in the tasks folder`);
	if (before.size > MAX_PLAN_BYTES) throw new PlanRefused(`${id} is too large to approve here: review it in an editor and approve it with /brigadev:ready`);
	let text: string | undefined;
	try {
		text = readPlanText(before.path);
	} catch {
		throw new PlanRefused(`cannot read ${id}`);
	}
	if (text === undefined) throw new PlanRefused(`${id} is too large to approve here: review it in an editor and approve it with /brigadev:ready`);
	const gate = readyGate(text);
	if (gate.fingerprint !== fingerprint) throw new PlanRefused(`${id} changed since it was shown (now ${gate.fingerprint}): review this version, then approve it`);
	if (!gate.ok) throw new PlanRefused(`${id} does not pass the ready gate: ${gate.checks.filter((check) => !check.ok).map((check) => check.name).join(", ")}`);
	if (approvalState(text) === "current") throw new PlanRefused(`${id} is already approved as it is`);
	const approved = approvePlan(text, date, "web UI");
	hooks.afterRead?.();
	// Another process's edit since the read would be lost under the rename: refuse instead (the window left is the rename itself).
	const now = planFile(tasksDir, id);
	if (!now || stampOf(now) !== stampOf(before)) throw new PlanRefused(`${id} changed while it was being approved: review it again, then approve it`);
	writeFileAtomic(before.path, approved);
	return { path: before.path, fingerprint };
}
