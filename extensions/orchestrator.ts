/**
 * brigadev orchestrator: injects the ODD orchestrator contract into the
 * parent session's system prompt. Subagents never receive it.
 *
 * The prompt is re-read on every run, so editing assets/orchestrator.md
 * takes effect on the next prompt without /reload.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { repoDocsDir } from "../lib/repo-docs.ts";
import { appendSystemPromptOnce, ASSETS_ROOT, isChildSession, PACKAGE_ROOT, readSettings, settingsPath, writeSettings } from "../lib/runtime.ts";

// Session entries and the status key keep the pre-0.33 package name: old sessions store their on/off choice under it.
const HARNESS_ENTRY = "brigadev-harness";
const STATUS_KEY = "brigadev-harness";
/** Pi built-ins the parent searches with; Pi enables only read, bash, edit, and write by default. */
const SEARCH_TOOLS = ["grep", "find", "ls"];
/** Pi's built-in tool that runs scripts calling the other tools; on in the parent unless `codemode: false` in brigadev.json. */
const CODEMODE_TOOL = "codemode";

function codemodeEnabled(): boolean {
	return readSettings().codemode !== false;
}

/** How the loop uses codemode; appended after the orchestrator prompt while the tool is active. */
export function loadCodemodePrompt(): string {
	return readFileSync(join(ASSETS_ROOT, "codemode.md"), "utf8");
}

/** The orchestrator prompt with the assets root and this session's repo docs folder filled in. */
export function loadOrchestratorPrompt(cwd: string): string {
	return readFileSync(join(ASSETS_ROOT, "orchestrator.md"), "utf8").replaceAll("{{ASSETS_ROOT}}", ASSETS_ROOT).replaceAll("{{REPO_DOCS}}", repoDocsDir(cwd));
}

function packageVersion(): string {
	try {
		return JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")).version ?? "unknown";
	} catch {
		return "unknown";
	}
}

export default function (pi: ExtensionAPI) {
	if (isChildSession()) return;
	let enabled = true;

	/** Whether this Pi ships the codemode tool at all (it is registered, active or not); a Pi that cannot say is treated as not having it. */
	const hostHasCodemode = (): boolean => {
		try {
			return typeof pi.getAllTools === "function" && pi.getAllTools().some((tool) => tool.name === CODEMODE_TOOL);
		} catch {
			return false;
		}
	};

	const publishStatus = (ctx: ExtensionContext) => {
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, enabled ? undefined : "brigadev: harness off");
	};

	const restore = (ctx: ExtensionContext) => {
		enabled = true;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === HARNESS_ENTRY) {
				enabled = (entry.data as { enabled?: unknown } | undefined)?.enabled !== false;
			}
		}
		publishStatus(ctx);
	};

	/**
	 * Adds grep, find, ls, and (unless turned off) codemode to the active tools once per session start, keeping every other active
	 * tool; changes nothing when all are active. With codemode off it is not removed: Pi's own `defaultTools` may enable it.
	 */
	const activateParentTools = () => {
		// Codemode is only asked for when the host Pi has it; otherwise the tool list is left as it was.
		const wanted = codemodeEnabled() && hostHasCodemode() ? [...SEARCH_TOOLS, CODEMODE_TOOL] : SEARCH_TOOLS;
		const active = pi.getActiveTools();
		if (wanted.every((name) => active.includes(name))) return;
		pi.setActiveTools([...new Set([...active, ...wanted])]);
	};

	pi.on("session_start", async (_event, ctx) => {
		activateParentTools();
		restore(ctx);
	});
	pi.on("session_tree", async (_event, ctx) => restore(ctx));

	pi.on("before_agent_start", async (event, ctx) => {
		if (!enabled) return;
		try {
			appendSystemPromptOnce(event.systemPromptOptions, loadOrchestratorPrompt(ctx.cwd));
			if (pi.getActiveTools().includes(CODEMODE_TOOL)) appendSystemPromptOnce(event.systemPromptOptions, loadCodemodePrompt());
		} catch (error) {
			if (ctx.hasUI) ctx.ui.notify(`brigadev: could not load orchestrator prompt (${String(error)})`, "error");
		}
	});

	pi.registerCommand("brigadev:harness", {
		description: "Turn the brigadev orchestrator prompt on or off for this session: on | off",
		getArgumentCompletions: (prefix) => ["on", "off"].filter((v) => v.startsWith(prefix)).map((value) => ({ value, label: value })),
		handler: async (args, ctx) => {
			const value = args.trim();
			if (value !== "on" && value !== "off") return ctx.ui.notify(`brigadev harness is ${enabled ? "on" : "off"}. Usage: /brigadev:harness on|off`, "info");
			enabled = value === "on";
			pi.appendEntry(HARNESS_ENTRY, { enabled });
			publishStatus(ctx);
			ctx.ui.notify(`brigadev harness ${value} (takes effect on the next prompt)`, "info");
		},
	});

	pi.registerCommand("brigadev:codemode", {
		description: "Pi's codemode tool in this and new sessions (on by default): on | off",
		getArgumentCompletions: (prefix) => ["on", "off"].filter((v) => v.startsWith(prefix)).map((value) => ({ value, label: value })),
		handler: async (args, ctx) => {
			const value = args.trim();
			if (value !== "on" && value !== "off") {
				const state = codemodeEnabled() ? "on" : "off";
				const where = pi.getActiveTools().includes(CODEMODE_TOOL) ? "active in this session" : hostHasCodemode() ? "not active in this session" : "not available: this Pi has no codemode tool";
				return ctx.ui.notify(`codemode: ${state} (${where})\nUsage: /brigadev:codemode on|off`, "info");
			}
			const on = value === "on";
			writeSettings({ codemode: on });
			const active = pi.getActiveTools();
			if (on && !hostHasCodemode()) return ctx.ui.notify("brigadev codemode on (saved), but this Pi has no codemode tool, so nothing changes in this session", "warning");
			if (on && !active.includes(CODEMODE_TOOL)) pi.setActiveTools([...active, CODEMODE_TOOL]);
			if (!on && active.includes(CODEMODE_TOOL)) pi.setActiveTools(active.filter((name) => name !== CODEMODE_TOOL));
			ctx.ui.notify(`brigadev codemode ${value} (this session and new ones)`, "info");
		},
	});

	pi.registerCommand("brigadev:status", {
		description: "Show brigadev harness status",
		handler: async (_args, ctx) => {
			ctx.ui.notify(
				[
					`brigadev v${packageVersion()}`,
					`orchestrator prompt: ${enabled ? "on" : "off"}`,
					`codemode: ${codemodeEnabled() ? "on" : "off"}`,
					`assets: ${ASSETS_ROOT}`,
					`repo docs: ${repoDocsDir(ctx.cwd)}`,
					`settings: ${settingsPath()}`,
					"commands: /brigadev:start (alt+w), /brigadev:doctor, /brigadev:profile, /brigadev:cost, /brigadev:changes (alt+g), /brigadev:runs (alt+a), /brigadev:mode, /brigadev:agents, /brigadev:ui, /brigadev:harness, /brigadev:codemode, /review, /track",
				].join("\n"),
				"info",
			);
		},
	});
}
