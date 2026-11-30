/**
 * brigadev ready: /brigadev:ready [feature-doc] runs the ready gate on a plan and, after one confirm, writes its approval
 * receipt (plan-first-workflow S3). The receipt is what lets `brigadev-runner start` run the plan unattended.
 *
 * A user command only: no tools, no hooks, no prompt text, so the agent can never approve its own plan. The write is
 * deterministic code, made only when the doc still reads as the user saw it in the confirm.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { approvalOf, approvalState, approvePlan, readyGate } from "../lib/plan-gate.ts";
import { expandHome } from "../lib/paths.ts";
import { repoDocsDir } from "../lib/repo-docs.ts";
import { isChildSession } from "../lib/runtime.ts";
import { writeFileAtomic } from "../lib/ticket-list.ts";

const USAGE = "Usage: /brigadev:ready [feature-doc]  (a path, or a name under the repo docs tasks/; none: pick one)";

function report(path: string, text: string): { ok: boolean; body: string } {
	const gate = readyGate(text);
	const lines = [`Ready gate for ${path}:`];
	for (const check of gate.checks) lines.push(check.ok ? `✓ ${check.name}` : `✗ ${check.name}: ${check.problems.join("; ")}`);
	const approval = approvalOf(text);
	const state = approvalState(text);
	const approvalText = state === "missing" ? "missing" : state === "current" ? `current (${approval!.date})` : `stale (approved ${approval!.date} as ${approval!.fingerprint})`;
	lines.push(`Fingerprint: ${gate.fingerprint}. Approval: ${approvalText}.`);
	return { ok: gate.ok, body: lines.join("\n") };
}

/** The header's `Branch:` value, for the run hint. */
function branchOf(text: string): string | undefined {
	return /Branch: `([^`]+)`/.exec(text.split("\n## ")[0])?.[1];
}

function localDate(): string {
	const now = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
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
				if (docs.length === 0) return ctx.ui.notify(`No feature documents in ${tasksDir}.\n${USAGE}`, "warning");
				if (!ctx.hasUI) return ctx.ui.notify(`${USAGE}\nFeature documents: ${docs.join(", ")}`, "info");
				const picked = await ctx.ui.select("Which plan?", docs);
				if (!picked) return;
				arg = picked;
			}
			const path = isAbsolute(expandHome(arg)) || arg.includes("/") ? resolve(ctx.cwd, expandHome(arg)) : join(tasksDir, arg.endsWith(".md") ? arg : `${arg}.md`);

			let text: string;
			try {
				text = readFileSync(path, "utf8");
			} catch (error) {
				return ctx.ui.notify(`cannot read ${path}: ${(error as Error).message}\n${USAGE}`, "warning");
			}
			const shown = report(path, text);
			if (!shown.ok) return ctx.ui.notify(`${shown.body}\nNot ready: fix the items above, then run /brigadev:ready again.`, "warning");
			if (approvalState(text) === "current") return ctx.ui.notify(`${shown.body}\nAlready approved on ${approvalOf(text)!.date}; nothing to do.`, "info");
			if (!ctx.hasUI) return ctx.ui.notify(`${shown.body}\nno UI: nothing approved. Run /brigadev:ready in an interactive session.`, "info");

			const approve = await ctx.ui.confirm(
				"brigadev: approve this plan?",
				`${shown.body}\n\nApproving lets \`brigadev-runner start ${path}\` run it unattended. Any later change to the header, Specs, or Tasks needs a new approval.`,
			);
			if (!approve) return ctx.ui.notify("Plan not approved; nothing written.", "info");

			// The receipt is for what the user saw: an edit while the dialog was open (the agent's, an editor's) voids it.
			let now: string;
			try {
				now = readFileSync(path, "utf8");
			} catch (error) {
				return ctx.ui.notify(`cannot read ${path}: ${(error as Error).message}; nothing written.`, "warning");
			}
			if (now !== text) return ctx.ui.notify(`${path} changed while you were reading it; nothing written. Run /brigadev:ready again.`, "warning");
			const approved = approvePlan(text, localDate());
			writeFileAtomic(path, approved);
			const branch = branchOf(text);
			const worktree = branch ? `git worktree add ../<repo>-runner ${branch}` : "git worktree add ../<repo>-runner -b <branch>";
			return ctx.ui.notify(
				`Approved ${approvalOf(approved)!.fingerprint}.\nRun it unattended from a linked worktree on its branch (\`${worktree}\`, add -b for a new branch): brigadev-runner start ${path}\nOr ask the agent to build it in this session.`,
				"info",
			);
		},
	});
}
