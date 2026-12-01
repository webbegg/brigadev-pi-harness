// The plans the web UI's plan view shows (plan-first-workflow S7): snapshots of the feature documents in the repo docs `tasks/`
// folder, each with its ready gate and approval state, and the approval the page asks for.
//
// The approval is deterministic code, never the agent: the page sends the doc's file name and the fingerprint it showed, and the
// receipt is written only when the plan still has that fingerprint and passes the gate (the same receipt `/brigadev:ready` writes).
// Pi-free, so it can be tested without a session.

import { lstatSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { isFingerprint, isPlanName } from "./bus.ts";
import { MAX_PLAN_BYTES, readPlanText } from "./plan-file.ts";
import { type ApprovalState, approvalOf, approvalState, approvePlan, type GateCheck, readyGate, type ReviewState, reviewOf, reviewState, type Severity } from "./plan-gate.ts";
import { planCard } from "./plan-card.ts";
import { type PlanFinding, reviewFindings } from "./plan-review.ts";
import { parseTicketList, writeFileAtomic } from "./ticket-list.ts";

/** Newest plans kept in the view. */
export const MAX_PLANS = 50;
export { isFingerprint, isPlanName, MAX_PLAN_BYTES };

export interface PlanSnapshot {
	/** The file name in `tasks/`. */
	id: string;
	path: string;
	/** `path` with the home folder as `~`, for what the page shows and puts in a message or command. */
	display: string;
	/** The first `# ` heading, else the file name. */
	title: string;
	mtime: number;
	/** The document, absent when it is over MAX_PLAN_BYTES (then `tooLarge`, an unchecked gate, and no fingerprint: not approvable here). */
	text?: string;
	tooLarge?: boolean;
	gate: { ok: boolean; checks: GateCheck[] };
	fingerprint: string;
	approval: { state: ApprovalState; fingerprint?: string; date?: string };
	/** The plan review receipt (S8) and, when it is of this version, its findings. */
	review: { state: ReviewState; fingerprint?: string; date?: string; counts?: Record<Severity, number> };
	findings: PlanFinding[];
	/** Listed by default (one-gesture S5): open tickets, or not approved and changed in the last ACTIVE_DAYS; the rest is finished history. */
	active: boolean;
	/** The approval card's text (lib/plan-card.ts) when the gate passes. */
	card?: string;
}

/** How long a plan with no open ticket and no current approval stays listed by default. */
export const ACTIVE_DAYS = 14;
const OPEN_STATUSES = new Set(["pending", "in_progress", "blocked"]);

/** Whether the Plans panel lists the plan by default (one-gesture S5). */
export function isActivePlan(text: string, mtime: number, now: number = Date.now()): boolean {
	// Only a known open status: an old line with no status tail, or one the parser does not know, is not open work.
	if (parseTicketList(text.replace(/\r\n/g, "\n")).tickets.some((t) => t.status !== undefined && OPEN_STATUSES.has(t.status))) return true;
	return approvalState(text) !== "current" && now - mtime <= ACTIVE_DAYS * 24 * 3600 * 1000;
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

export function planSnapshot(id: string, path: string, text: string, mtime: number, now: number = Date.now()): PlanSnapshot {
	if (Buffer.byteLength(text, "utf8") > MAX_PLAN_BYTES) return tooLargeSnapshot(id, path, mtime);
	const gate = readyGate(text);
	const approval = approvalOf(text);
	const review = reviewOf(text);
	const title = /^# (.+)$/m.exec(text)?.[1]?.trim() || id.replace(/\.md$/, "");
	return {
		id,
		path,
		display: displayPath(path),
		title,
		mtime,
		text,
		gate: { ok: gate.ok, checks: gate.checks },
		fingerprint: gate.fingerprint,
		approval: { state: approvalState(text), ...(approval ? { fingerprint: approval.fingerprint, date: approval.date } : {}) },
		review: { state: reviewState(text), ...(review ?? {}) },
		findings: reviewFindings(text),
		active: isActivePlan(text, mtime, now),
		...(gate.ok ? { card: planCard(text, displayPath(path)) } : {}),
	};
}

/**
 * A plan over MAX_PLAN_BYTES: listed, never read (the poll runs in the agent's process), and not approvable here, because the page could
 * not show what would be approved. `/brigadev:ready` approves it after a review in an editor.
 */
function tooLargeSnapshot(id: string, path: string, mtime: number): PlanSnapshot {
	return {
		id,
		path,
		display: displayPath(path),
		title: id.replace(/\.md$/, ""),
		mtime,
		tooLarge: true,
		gate: { ok: false, checks: [] },
		fingerprint: "",
		approval: { state: "missing" },
		review: { state: "missing" },
		findings: [],
		// Unread, so its tickets are unknown: listed, so it is not hidden.
		active: true,
	};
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

/** The plans in `tasksDir`, newest first, at most MAX_PLANS; empty when the folder does not exist. */
export function listPlans(tasksDir: string): PlanFile[] {
	let names: string[];
	try {
		names = readdirSync(tasksDir);
	} catch {
		return [];
	}
	const plans: PlanFile[] = [];
	for (const id of names) {
		const plan = isPlanName(id) ? planFile(tasksDir, id) : undefined;
		if (plan) plans.push(plan);
	}
	return plans.sort((a, b) => b.mtime - a.mtime || a.id.localeCompare(b.id)).slice(0, MAX_PLANS);
}

const stampOf = (plan: PlanFile) => `${plan.mtime}:${plan.size}:${plan.ino}`;

/**
 * Watches `tasksDir` by polling: each `scan()` returns the plans that are new or changed since the last scan (a file is read again only
 * when its mtime, size, or inode moved; one over MAX_PLAN_BYTES is never read) and the ones that are gone. `forget()` returns a removal for
 * every plan it reported, for a view that stops showing this folder.
 */
export function createPlanScanner(tasksDir: string): { scan(): Array<PlanSnapshot | PlanRemoved>; forget(): PlanRemoved[] } {
	const seen = new Map<string, string>();
	return {
		scan() {
			const out: Array<PlanSnapshot | PlanRemoved> = [];
			const present = new Set<string>();
			for (const plan of listPlans(tasksDir)) {
				present.add(plan.id);
				// An atomic write (rename) gives a new inode even when the size and the clock's mtime do not move.
				const stamp = stampOf(plan);
				if (seen.get(plan.id) === stamp) continue;
				if (plan.size > MAX_PLAN_BYTES) {
					seen.set(plan.id, stamp);
					out.push(tooLargeSnapshot(plan.id, plan.path, plan.mtime));
					continue;
				}
				let text: string | undefined;
				try {
					text = readPlanText(plan.path);
				} catch {
					continue;
				}
				seen.set(plan.id, stamp);
				out.push(text === undefined ? tooLargeSnapshot(plan.id, plan.path, plan.mtime) : planSnapshot(plan.id, plan.path, text, plan.mtime));
			}
			for (const id of [...seen.keys()]) {
				if (present.has(id)) continue;
				seen.delete(id);
				out.push({ id, removed: true });
			}
			return out;
		},
		forget() {
			const out = [...seen.keys()].map((id): PlanRemoved => ({ id, removed: true }));
			seen.clear();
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
 * Refuses (PlanRefused) when the name is not a plan listed in the folder as it is spelled (a case-insensitive filesystem would match
 * another spelling), is a symlink or not a file, is too large for the page to have shown it, cannot be read, does not have the fingerprint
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
	if (before.size > MAX_PLAN_BYTES) throw new PlanRefused(`${id} is too large for the plan view to show: review it in an editor and approve it with /brigadev:ready`);
	let text: string | undefined;
	try {
		text = readPlanText(before.path);
	} catch {
		throw new PlanRefused(`cannot read ${id}`);
	}
	if (text === undefined) throw new PlanRefused(`${id} is too large for the plan view to show: review it in an editor and approve it with /brigadev:ready`);
	const gate = readyGate(text);
	if (gate.fingerprint !== fingerprint) throw new PlanRefused(`${id} changed since the page showed it (now ${gate.fingerprint}): review this version, then approve it`);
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
