/**
 * brigadev ready: /brigadev:ready [feature-doc] runs the ready gate on a plan and, after one confirm, writes its approval
 * receipt (plan-first-workflow S3). The receipt is what lets `brigadev-runner start` run the plan unattended.
 *
 * The approval card (one-gesture-approval S3): when the agent settles and a plan's clean review was recorded in this session, code
 * shows the user the plan and asks Approve / Request changes / Not now, once per version.
 *
 * No tools and no prompt text, so the agent can never approve its own plan: only the user's choice in a dialog does. The write is
 * deterministic code, made only when the doc still reads as the user saw it.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CARD_CHOICES, cleanText, planCard } from "../lib/plan-card.ts";
import { displayPath, listPlans, localDate } from "../lib/plan-docs.ts";
import { readPlanText } from "../lib/plan-file.ts";
import { approvalOf, approvalState, approvePlan, readyGate, reviewOf } from "../lib/plan-gate.ts";
import { reviewCount } from "../lib/plan-review.ts";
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

type Ctx = ExtensionContext;

/** Write the receipt for `text`, the plan at `path` as the user saw it; nothing when the file changed since (the agent's or an editor's edit). */
function approveAsShown(ctx: Pick<Ctx, "ui">, path: string, text: string, again: string): void {
	let now: string;
	try {
		now = readFileSync(path, "utf8");
	} catch (error) {
		return ctx.ui.notify(`cannot read ${path}: ${(error as Error).message}; nothing written.`, "warning");
	}
	if (now !== text) return ctx.ui.notify(`${path} changed while you were reading it; nothing written. ${again}`, "warning");
	const approved = approvePlan(text, localDate());
	writeFileAtomic(path, approved);
	const branch = branchOf(text);
	const worktree = branch ? `git worktree add ../<repo>-runner ${branch}` : "git worktree add ../<repo>-runner -b <branch>";
	ctx.ui.notify(
		`Approved ${approvalOf(approved)!.fingerprint}.\nRun it unattended from a linked worktree on its branch (\`${worktree}\`, add -b for a new branch): brigadev-runner start ${path}\nOr ask the agent to build it in this session.`,
		"info",
	);
}

/** How many reviews each plan in `tasksDir` records, so a review recorded later in the session (of any version, R3-001) can be told apart. */
function reviewSnapshot(tasksDir: string): Map<string, number> {
	const out = new Map<string, number>();
	for (const plan of listPlans(tasksDir)) {
		try {
			const text = readPlanText(plan.path);
			out.set(plan.path, text === undefined ? 0 : reviewCount(text));
		} catch {
			out.set(plan.path, 0);
		}
	}
	return out;
}

const stampOf = (plan: { mtime: number; size: number; ino: number }) => `${plan.mtime}:${plan.size}:${plan.ino}`;

export default function (pi: ExtensionAPI) {
	if (isChildSession()) return;

	let atStart: Map<string, number> | undefined;
	/** `path` + fingerprint of each card shown: once per version per session (S3), so Not now holds for that version. */
	const cardShown = new Set<string>();
	/** Each plan's file stamp when a settle last judged it: an unchanged file is not read again (R4-001). */
	const judged = new Map<string, string>();

	pi.on("session_start", async (_event, ctx) => {
		atStart = reviewSnapshot(join(repoDocsDir(ctx.cwd), "tasks"));
	});

	pi.on("agent_settled", async (event, ctx) => {
		const tasksDir = join(repoDocsDir(ctx.cwd), "tasks");
		if (!atStart) {
			atStart = reviewSnapshot(tasksDir);
			return;
		}
		if (!ctx.hasUI || (event as { aborted?: boolean } | undefined)?.aborted) return;
		for (const plan of listPlans(tasksDir)) {
			const stamp = stampOf(plan);
			if (judged.get(plan.path) === stamp) continue;
			let text: string | undefined;
			try {
				text = readPlanText(plan.path);
			} catch {
				continue; // not judged: read again next settle
			}
			judged.set(plan.path, stamp);
			if (text === undefined || !reviewOf(text)) continue;
			const reviews = reviewCount(text);
			if (reviews <= (atStart.get(plan.path) ?? 0) || approvalState(text) === "current") continue;
			const gate = readyGate(text);
			const key = `${plan.path}\n${gate.fingerprint}`;
			if (!gate.ok || cardShown.has(key)) continue;
			cardShown.add(key);
			try {
				await showCard(ctx, plan.path, text);
			} catch (error) {
				// Offered again at the next settle: a failed dialog or write is not the user's answer.
				cardShown.delete(key);
				judged.delete(plan.path);
				ctx.ui.notify(`brigadev: the approval card failed: ${(error as Error).message}. Nothing was approved; it is offered again next time, or run /brigadev:ready.`, "warning");
			}
			return;
		}
	});

	/** The card for a plan that passes the gate: Approve writes the receipt, Request changes sends the user's words to the agent. */
	async function showCard(ctx: Ctx, path: string, text: string): Promise<void> {
		const display = cleanText(displayPath(path)).replace(/\n/g, " ");
		const title = cleanText(text.replace(/\r\n/g, "\n").split("\n").find((line) => line.startsWith("# "))?.slice(2) ?? "").trim() || display;
		const approval = approvalOf(text);
		const stale = approval && approvalState(text) === "stale" ? `\n\nApproval: stale (approved ${approval.date} as ${approval.fingerprint}).` : "";
		ctx.ui.notify(
			`${planCard(text, display)}${stale}\n\nApproving lets \`brigadev-runner start ${cleanText(path)}\` run it unattended. Any later change to the header, Specs, Decisions, or Tasks needs a new approval.`,
			"info",
		);
		const choice = await ctx.ui.select(`Approve "${title}"?`, [...CARD_CHOICES]);
		if (choice === "Approve") return approveAsShown(ctx, path, text, "Run /brigadev:ready again.");
		if (choice === "Request changes") {
			const words = (await ctx.ui.input("What should change in the plan?"))?.trim();
			if (!words) return ctx.ui.notify("Nothing sent; the plan is not approved.", "info");
			pi.sendUserMessage(`[plan ${display}] ${words}`, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
			return;
		}
		ctx.ui.notify(`Not approved. Approve it later with /brigadev:ready ${display} or in the /brigadev:web Plans panel.`, "info");
	}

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

			// The same card as after a review (one-gesture S4); an edit while it was open (the agent's, an editor's) voids the approval.
			cardShown.add(`${path}\n${readyGate(text).fingerprint}`);
			return showCard(ctx, path, text);
		},
	});
}
