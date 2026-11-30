// The plans the web UI's plan view shows (plan-first-workflow S7): snapshots of the feature documents in the repo docs `tasks/`
// folder, each with its ready gate and approval state, and the approval the page asks for.
//
// The approval is deterministic code, never the agent: the page sends the doc's file name and the fingerprint it showed, and the
// receipt is written only when the plan still has that fingerprint and passes the gate (the same receipt `/brigadev:ready` writes).
// Pi-free, so it can be tested without a session.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { isFingerprint, isPlanName } from "./bus.ts";
import { type ApprovalState, approvalOf, approvalState, approvePlan, type GateCheck, readyGate } from "./plan-gate.ts";
import { writeFileAtomic } from "./ticket-list.ts";

/** Newest plans kept in the view. */
export const MAX_PLANS = 50;
/** A larger document is listed without its text (its gate is still shown). */
export const MAX_PLAN_BYTES = 512 * 1024;
export { isFingerprint, isPlanName };

export interface PlanSnapshot {
	/** The file name in `tasks/`. */
	id: string;
	path: string;
	/** `path` with the home folder as `~`, for what the page shows and puts in a message or command. */
	display: string;
	/** The first `# ` heading, else the file name. */
	title: string;
	mtime: number;
	/** The document, absent when it is over MAX_PLAN_BYTES. */
	text?: string;
	tooLarge?: boolean;
	gate: { ok: boolean; checks: GateCheck[] };
	fingerprint: string;
	approval: { state: ApprovalState; fingerprint?: string; date?: string };
}

/** The view's event for a plan that is gone from `tasks/`. */
export interface PlanRemoved {
	id: string;
	removed: true;
}

/** `path` with the home folder written `~`. */
export function displayPath(path: string, home: string = homedir()): string {
	return home && (path === home || path.startsWith(home + sep)) ? `~${path.slice(home.length)}` : path;
}

export function planSnapshot(id: string, path: string, text: string, mtime: number): PlanSnapshot {
	const gate = readyGate(text);
	const approval = approvalOf(text);
	const title = /^# (.+)$/m.exec(text)?.[1]?.trim() || id.replace(/\.md$/, "");
	const large = Buffer.byteLength(text, "utf8") > MAX_PLAN_BYTES;
	return {
		id,
		path,
		display: displayPath(path),
		title,
		mtime,
		...(large ? { tooLarge: true } : { text }),
		gate: { ok: gate.ok, checks: gate.checks },
		fingerprint: gate.fingerprint,
		approval: { state: approvalState(text), ...(approval ? { fingerprint: approval.fingerprint, date: approval.date } : {}) },
	};
}

/** The plans in `tasksDir`, newest first, at most MAX_PLANS; empty when the folder does not exist. */
export function listPlans(tasksDir: string): Array<{ id: string; path: string; mtime: number; size: number; ino: number }> {
	let names: string[];
	try {
		names = readdirSync(tasksDir);
	} catch {
		return [];
	}
	const plans: Array<{ id: string; path: string; mtime: number; size: number; ino: number }> = [];
	for (const id of names) {
		if (!isPlanName(id)) continue;
		const path = join(tasksDir, id);
		try {
			const stats = statSync(path);
			if (stats.isFile()) plans.push({ id, path, mtime: stats.mtimeMs, size: stats.size, ino: stats.ino });
		} catch {
			// gone between the listing and the stat
		}
	}
	return plans.sort((a, b) => b.mtime - a.mtime || a.id.localeCompare(b.id)).slice(0, MAX_PLANS);
}

/**
 * Watches `tasksDir` by polling: each `scan()` returns the plans that are new or changed since the last scan (a file is read again only
 * when its mtime, size, or inode moved) and the ones that are gone.
 */
export function createPlanScanner(tasksDir: string): { scan(): Array<PlanSnapshot | PlanRemoved> } {
	const seen = new Map<string, string>();
	return {
		scan() {
			const out: Array<PlanSnapshot | PlanRemoved> = [];
			const present = new Set<string>();
			for (const plan of listPlans(tasksDir)) {
				present.add(plan.id);
				// An atomic write (rename) gives a new inode even when the size and the clock's mtime do not move.
				const stamp = `${plan.mtime}:${plan.size}:${plan.ino}`;
				if (seen.get(plan.id) === stamp) continue;
				let text: string;
				try {
					text = readFileSync(plan.path, "utf8");
				} catch {
					continue;
				}
				seen.set(plan.id, stamp);
				out.push(planSnapshot(plan.id, plan.path, text, plan.mtime));
			}
			for (const id of [...seen.keys()]) {
				if (present.has(id)) continue;
				seen.delete(id);
				out.push({ id, removed: true });
			}
			return out;
		},
	};
}

/** Today as YYYY-MM-DD in local time: the receipt's date. */
export function localDate(now: Date = new Date()): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** A web approval that does not apply (the plan changed, fails the gate, is already approved): the page is told why. */
export class PlanRefused extends Error {}

/**
 * Approve plan `id` in `tasksDir` as the page showed it (`fingerprint`): writes the receipt and a `## Log` line, atomically.
 * Refuses (PlanRefused) when the name is not a plan, the file cannot be read, the gate fails, the plan's fingerprint is not the one
 * shown (it changed since), or it is already approved as it is.
 */
export function approvePlanFile(tasksDir: string, id: string, fingerprint: string, date: string): { path: string; fingerprint: string } {
	if (!isPlanName(id) || !isFingerprint(fingerprint)) throw new PlanRefused("not a plan in the tasks folder");
	const path = join(tasksDir, id);
	let text: string;
	try {
		if (!statSync(path).isFile()) throw new Error("not a file");
		text = readFileSync(path, "utf8");
	} catch {
		throw new PlanRefused(`cannot read ${id}`);
	}
	const gate = readyGate(text);
	if (gate.fingerprint !== fingerprint) throw new PlanRefused(`${id} changed since the page showed it (now ${gate.fingerprint}): review this version, then approve it`);
	if (!gate.ok) throw new PlanRefused(`${id} does not pass the ready gate: ${gate.checks.filter((check) => !check.ok).map((check) => check.name).join(", ")}`);
	if (approvalState(text) === "current") throw new PlanRefused(`${id} is already approved as it is`);
	writeFileAtomic(path, approvePlan(text, date, "web UI"));
	return { path, fingerprint };
}
