/**
 * brigadev ready: /brigadev:ready [feature-doc] runs the ready gate on a plan and, after one confirm, writes its approval receipt
 * (plan-first-workflow S3). The receipt is what lets `brigadev-runner start` run the plan unattended. It is the terminal fallback of
 * plan approval (grill-planning S3): a one-line summary of the exact version, its `(allow)` decisions whole, and one confirm.
 *
 * No tools, no event hooks, and no prompt text, so the agent can never approve its own plan: only the user's answer to the confirm does,
 * or the auto-approve the user turned on (/brigadev:autoapprove, also only a command; lib/plan-auto-approve.ts).
 * The write is deterministic code, made only when the doc still reads as the user saw it. Everything printed from the plan or its file
 * name goes through cleanText: both are agent-written.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { displayPath, localDate } from "../lib/plan-docs.ts";
import { approvalOf, approvalState, approvePlan, readyGate } from "../lib/plan-gate.ts";
import { cleanText, planSummary } from "../lib/plan-summary.ts";
import { expandHome } from "../lib/paths.ts";
import { repoDocsDir } from "../lib/repo-docs.ts";
import { isChildSession, readSettings, writeSettings } from "../lib/runtime.ts";
import { PLAN_AUTO_ENTRY, savedAutoApprove, sessionAutoApprove, type BranchEntry } from "../lib/plan-auto-approve.ts";
import { writeFileAtomic } from "../lib/ticket-list.ts";

const USAGE = "Usage: /brigadev:ready [feature-doc]  (a path, or a name under the repo docs tasks/; none: pick one)";
const AUTO_USAGE =
	"Usage: /brigadev:autoapprove [on|off|always|never|status]  (on/off: this session; always/never: every session, saved in brigadev.json; status or none: show it)";

/** This session's choice and the saved default, for `/brigadev:autoapprove status`. */
function autoApproveStatus(entries: readonly BranchEntry[]): string {
	const session = sessionAutoApprove(entries);
	const saved = savedAutoApprove(readSettings());
	const sessionText = session === undefined ? "not chosen" : session;
	const savedText = saved === undefined ? "not set (offered on the first clean plan)" : saved ? "always" : "never";
	return `Auto-approve of clean plans. This session: ${sessionText}. Saved default: ${savedText}. Plans with (allow) decisions always wait for /brigadev:ready.\n${AUTO_USAGE}`;
}

/** The gate's checklist, for a plan that fails it or a session without a UI. */
function checklist(shown: string, text: string): string {
	const gate = readyGate(text);
	const lines = [`Ready gate for ${shown}:`];
	for (const check of gate.checks) lines.push(check.ok ? `✓ ${check.name}` : `✗ ${check.name}: ${check.problems.join("; ")}`);
	const approval = approvalOf(text);
	const state = approvalState(text);
	const approvalText = state === "missing" ? "missing" : state === "current" ? `current (${approval!.date})` : `stale (approved ${approval!.date} as ${approval!.fingerprint})`;
	lines.push(`Fingerprint: ${gate.fingerprint}. Approval: ${approvalText}.`);
	return cleanText(lines.join("\n"));
}

/** `labels` with a repeat suffixed ` (2)`, ` (3)`, …, so that each label picks exactly one entry. */
function uniqueLabels(labels: string[]): string[] {
	const seen = new Set<string>();
	return labels.map((label) => {
		let out = label;
		for (let n = 2; seen.has(out); n++) out = `${label} (${n})`;
		seen.add(out);
		return out;
	});
}

/** The header's `Branch:` value, for the run hint. */
function branchOf(text: string): string | undefined {
	return /Branch: `([^`]+)`/.exec(text.split("\n## ")[0])?.[1];
}

/** Write the receipt for `text`, the plan at `path` as the user saw it; nothing when the file changed since (the agent's or an editor's edit). */
function approveAsShown(ctx: Pick<ExtensionContext, "ui">, path: string, shown: string, text: string): void {
	let now: string;
	try {
		now = readFileSync(path, "utf8");
	} catch (error) {
		return ctx.ui.notify(cleanText(`cannot read ${shown}: ${(error as Error).message}; nothing written.`), "warning");
	}
	if (now !== text) return ctx.ui.notify(`${shown} changed while you were reading it; nothing written. Run /brigadev:ready again.`, "warning");
	const approved = approvePlan(text, localDate());
	writeFileAtomic(path, approved);
	const branch = branchOf(text);
	const worktree = branch ? `git worktree add ../<repo>-runner ${branch}` : "git worktree add ../<repo>-runner -b <branch>";
	ctx.ui.notify(
		cleanText(
			`Approved ${approvalOf(approved)!.fingerprint}.\nRun it unattended from a linked worktree on its branch (\`${worktree}\`, add -b for a new branch): brigadev-runner start ${shown}\nOr ask the agent to build it in this session.`,
		),
		"info",
	);
}

export default function (pi: ExtensionAPI) {
	if (isChildSession()) return;

	pi.registerCommand("brigadev:ready", {
		description: "Run the ready gate on a feature document and approve this exact version for the unattended runner. Args: [feature-doc]",
		handler: async (args, ctx) => {
			const tasksDir = join(repoDocsDir(ctx.cwd), "tasks");
			let arg = args.trim();
			if (!arg) {
				let docs: string[] = [];
				try {
					docs = readdirSync(tasksDir)
						.filter((name) => name.endsWith(".md"))
						.map((name) => ({ name, mtime: statSync(join(tasksDir, name)).mtimeMs }))
						.sort((a, b) => b.mtime - a.mtime)
						.map((doc) => doc.name);
				} catch {
					// no tasks/ folder yet: same as empty
				}
				if (docs.length === 0) return ctx.ui.notify(cleanText(`No feature documents in ${tasksDir}.\n${USAGE}`), "warning");
				// File names are agent-written: the list shows them cleaned, and the pick maps back to the name on disk. Two names can clean
				// to the same text (a real ESC and the literal `\x1b`): a repeat gets ` (2)`, so every label names one file.
				const labels = uniqueLabels(docs.map(cleanText));
				if (!ctx.hasUI) return ctx.ui.notify(`${USAGE}\nFeature documents: ${labels.join(", ")}`, "info");
				const picked = await ctx.ui.select("Which plan?", labels);
				const at = picked === undefined ? -1 : labels.indexOf(picked);
				if (at === -1) return;
				arg = docs[at];
			}
			const path = isAbsolute(expandHome(arg)) || arg.includes("/") ? resolve(ctx.cwd, expandHome(arg)) : join(tasksDir, arg.endsWith(".md") ? arg : `${arg}.md`);
			const shown = cleanText(displayPath(path)).replace(/\n/g, " ");

			let text: string;
			try {
				text = readFileSync(path, "utf8");
			} catch (error) {
				return ctx.ui.notify(cleanText(`cannot read ${shown}: ${(error as Error).message}\n${USAGE}`), "warning");
			}
			if (!readyGate(text).ok) return ctx.ui.notify(`${checklist(shown, text)}\nNot ready: fix the items above, then run /brigadev:ready again.`, "warning");
			if (approvalState(text) === "current") return ctx.ui.notify(`${checklist(shown, text)}\nAlready approved on ${approvalOf(text)!.date}; nothing to do.`, "info");
			if (!ctx.hasUI) return ctx.ui.notify(`${checklist(shown, text)}\nno UI: nothing approved. Run /brigadev:ready in an interactive session.`, "info");

			const title = cleanText(text.replace(/\r\n/g, "\n").split("\n").find((line) => line.startsWith("# "))?.slice(2) ?? "").trim() || shown;
			const approval = approvalOf(text);
			const stale = approval && approvalState(text) === "stale" ? `\nApproval: stale (approved ${approval.date} as ${approval.fingerprint}).` : "";
			const body = `${planSummary(text, shown)}${stale}\nApproving lets \`brigadev-runner start ${shown}\` run it unattended; any later change to the header, Specs, Decisions, or Tasks needs a new approval.`;
			let yes: boolean;
			try {
				yes = await ctx.ui.confirm(`Approve "${title}"?`, body);
			} catch (error) {
				return ctx.ui.notify(cleanText(`Not approved: the confirm failed (${(error as Error).message}). Run /brigadev:ready ${shown} again.`), "warning");
			}
			if (yes) return approveAsShown(ctx, path, shown, text);
			ctx.ui.notify(`Not approved. Approve it later with /brigadev:ready ${shown}.`, "info");
		},
	});

	// Auto-approve (plan-auto-approve S4): only this user command changes it; the agent has no tool for it.
	pi.registerCommand("brigadev:autoapprove", {
		description: "Auto-approve clean plans: on/off for this session, always/never for every session, status. Args: [on|off|always|never|status]",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			const setSession = (on: boolean) => pi.appendEntry(PLAN_AUTO_ENTRY, { on });
			const saveDefault = (on: boolean) => writeSettings({ plans: { ...readSettings().plans, autoApprove: on } });
			switch (arg) {
				case "on":
					setSession(true);
					return ctx.ui.notify("Auto-approve is on for this session: a clean plan is approved by code and built here. Plans with (allow) decisions still wait for /brigadev:ready.", "info");
				case "off":
					setSession(false);
					return ctx.ui.notify("Auto-approve is off for this session: approve plans with /brigadev:ready.", "info");
				case "always":
					saveDefault(true);
					setSession(true);
					return ctx.ui.notify("Auto-approve is on in every session (saved in brigadev.json), this one included. Plans with (allow) decisions still wait for /brigadev:ready.", "info");
				case "never":
					saveDefault(false);
					setSession(false);
					return ctx.ui.notify("Auto-approve is off in every session and never offered (saved in brigadev.json). /brigadev:autoapprove on turns it on for one session.", "info");
				case "":
				case "status":
					return ctx.ui.notify(autoApproveStatus(ctx.sessionManager.getBranch() as readonly BranchEntry[]), "info");
				default:
					return ctx.ui.notify(AUTO_USAGE, "warning");
			}
		},
	});
}
