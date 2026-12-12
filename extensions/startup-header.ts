/**
 * brigadev startup header: replaces Pi's startup header with the branded one (lib/startup-header.ts). `ctrl+o` (Pi's tool-expand
 * key) shows the full key hints. Never in a subagent child, outside the TUI, under `quietStartup: true`, or with `ui.header: false`
 * (/brigadev:ui header off restores Pi's header at once).
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { keyHint, keyText, rawKeyHint, VERSION, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getTerminalColorMode, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { effectiveProfile, readProfiles } from "../lib/profiles-store.ts";
import { isChildSession, PACKAGE_ROOT, readSettings } from "../lib/runtime.ts";
import { infoSegments, renderHeader, shouldInstallHeader, type HeaderInput } from "../lib/startup-header.ts";

const GIT_TIMEOUT_MS = 1500;

const packageVersion = (() => {
	try {
		return String(JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")).version ?? "?");
	} catch {
		return "?";
	}
})();

type Painter = { fg: (tone: "accent" | "muted" | "dim" | "text", text: string) => string; appearance?: string };

/** Pi's compact key hints, as its own header lists them. */
const compactHints = (theme: Painter) =>
	[keyHint("app.interrupt", "interrupt"), rawKeyHint(`${keyText("app.clear")}/${keyText("app.exit")}`, "clear/exit"), rawKeyHint("/", "commands"), rawKeyHint("!", "bash"), keyHint("app.tools.expand", "more")].join(
		theme.fg("muted", " · "),
	);

/** Pi's expanded key hints, then its onboarding line. */
const expandedHints = (theme: Painter) =>
	[
		keyHint("app.interrupt", "to interrupt"),
		keyHint("app.clear", "to clear"),
		rawKeyHint(`${keyText("app.clear")} twice`, "to exit"),
		keyHint("app.exit", "to exit (empty)"),
		keyHint("app.suspend", "to suspend"),
		keyHint("tui.editor.deleteToLineEnd", "to delete to end"),
		keyHint("app.thinking.cycle", "to cycle thinking level"),
		rawKeyHint(`${keyText("app.model.cycleForward")}/${keyText("app.model.cycleBackward")}`, "to cycle models"),
		keyHint("app.model.select", "to select model"),
		keyHint("app.tools.expand", "to expand tools"),
		keyHint("app.thinking.toggle", "to expand thinking"),
		keyHint("app.editor.external", "for external editor"),
		rawKeyHint("/", "for commands"),
		rawKeyHint("!", "to run bash"),
		rawKeyHint("!!", "to run bash (no context)"),
		keyHint("app.message.followUp", "to queue follow-up"),
		keyHint("app.message.dequeue", "to edit all queued messages"),
		keyHint("app.clipboard.pasteImage", "to paste files on macOS, images, or text"),
		rawKeyHint("drop files", "to attach"),
		theme.fg("dim", "Pi can explain its own features and look up its docs. Ask it how to use or extend Pi."),
	].join("\n");

/**
 * Sets brigadev's header when it should show, else Pi's own (`setHeader(undefined)`). It installs at once; the git branch fills in
 * afterwards and re-renders, without holding up the caller. Hints and colors are built on each render, so they follow theme changes.
 */
export function installStartupHeader(pi: ExtensionAPI, ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	const settings = readSettings();
	const quietStartup = (pi.getSettings?.() as { quietStartup?: boolean | "header" } | undefined)?.quietStartup;
	if (!shouldInstallHeader({ child: isChildSession(), mode: ctx.mode, uiHeader: settings.ui?.header, quietStartup })) {
		ctx.ui.setHeader(undefined);
		return;
	}
	const profile = effectiveProfile(readProfiles().file, ctx.sessionManager.getBranch() as never);
	const info = { cwd: ctx.cwd, defaultMode: settings.defaultMode, profile: profile.source !== "none" ? profile.name : undefined, env: process.env, homedir: homedir() };
	let branch: string | undefined;
	let requestRender: (() => void) | undefined;

	ctx.ui.setHeader((tui, theme) => {
		requestRender = () => tui.requestRender();
		const painter = theme as unknown as Painter;
		let expanded = false;
		return {
			render(width: number): string[] {
				const input: HeaderInput = {
					version: packageVersion,
					piVersion: VERSION,
					segments: infoSegments({ ...info, branch }),
					hints: compactHints(painter),
					expandedHints: expandedHints(painter),
					expanded,
					color: getTerminalColorMode() === "truecolor" && painter.appearance !== "light" ? "truecolor" : "theme",
				};
				const tone = (name: "accent" | "muted" | "dim" | "text") => (text: string) => painter.fg(name, text);
				return renderHeader(input, width, { visibleWidth, truncateToWidth, accent: tone("accent"), muted: tone("muted"), dim: tone("dim"), text: tone("text") });
			},
			invalidate() {},
			setExpanded(next: boolean) {
				expanded = next;
			},
		};
	});

	void pi
		.exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: ctx.cwd, timeout: GIT_TIMEOUT_MS })
		.then((result) => {
			const found = result.code === 0 ? result.stdout.trim() : "";
			if (!found || found === "HEAD") return;
			branch = found;
			requestRender?.();
		})
		.catch(() => undefined);
}

export default function (pi: ExtensionAPI) {
	if (isChildSession()) return;
	pi.on("session_start", async (_event, ctx) => installStartupHeader(pi, ctx));
}
