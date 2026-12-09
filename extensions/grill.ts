/**
 * brigadev grill: /brigadev:grill <topic> starts the terminal grill (terminal-grill S1). It only sends the agent one user message
 * that points at assets/grill.md, the grill's single definition, with the topic verbatim; the agent then interviews the user with
 * ask_user_choice and keeps everything in the feature document (no tool, no state file, no event hook).
 */

import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ASSETS_ROOT, isChildSession } from "../lib/runtime.ts";

export const GRILL_DOC = join(ASSETS_ROOT, "grill.md");
const USAGE = "Usage: /brigadev:grill <topic>";

/** The request the command sends: where the grill is defined, and the topic as data. */
export function grillRequest(topic: string): string {
	return [
		`Grill this topic: read ${GRILL_DOC} and follow its full grill (questions one at a time, then the specs, then the tasks, then the plan review).`,
		"The topic below, verbatim, is L1 of a new feature document unless grill.md's resume rule applies (it names an existing feature document, which keeps its L1).",
		"",
		"Topic:",
		topic,
	].join("\n");
}

export default function (pi: ExtensionAPI) {
	if (isChildSession()) return;

	pi.registerCommand("brigadev:grill", {
		description: "Plan a feature by grilling: one question at a time, then accept its specs and tasks. Args: <topic> (or an existing feature document to resume)",
		handler: async (args, ctx) => {
			const topic = args.trim();
			if (!topic) return ctx.ui.notify(USAGE, "warning");
			// expandPromptTemplates makes pi treat the text like typed input; a busy agent gets it after its current work.
			pi.sendUserMessage(grillRequest(topic), ctx.isIdle() ? { expandPromptTemplates: true } : { expandPromptTemplates: true, deliverAs: "followUp" });
		},
	});
}
