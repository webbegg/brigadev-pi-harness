// The branded startup header (startup-header S1, S2): a 2-row pixel `BRIGADEV` wordmark with the tagline and the versions beside
// it, a startup info line, and Pi's key hints; a compact card below 34 columns. Pure: width measuring, truncation, and theme colors come from the
// caller, so this file imports nothing from Pi.

import { basename, resolve, sep } from "node:path";
import { brigadevHome, LAUNCHER_PACKAGE_ENV } from "./launcher.mjs";

export const TAGLINE = "one orchestrator · a focused crew · evidence before every PR";

/**
 * `BRIGADEV` in a 4-pixel-tall block font (3 pixels wide, a 1-pixel gap), drawn with half blocks: two pixel rows per terminal
 * row, so 2 rows of 31 columns.
 */
export const WORDMARK: readonly string[] = (() => {
	const font: Record<string, readonly string[]> = {
		B: ["##.", "###", "#.#", "###"],
		R: ["###", "#.#", "##.", "#.#"],
		I: ["###", ".#.", ".#.", "###"],
		G: ["###", "#..", "#.#", "###"],
		A: [".##", "#.#", "###", "#.#"],
		D: ["##.", "#.#", "#.#", "##."],
		E: ["###", "##.", "#..", "###"],
		V: ["#.#", "#.#", "#.#", ".#."],
	};
	const pixels = [0, 1, 2, 3].map((row) => [..."BRIGADEV"].map((letter) => font[letter][row]).join("."));
	const half = (top: boolean, bottom: boolean) => (top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " ");
	return [0, 2].map((row) => [...pixels[row]].map((pixel, i) => half(pixel === "#", pixels[row + 1][i] === "#")).join(""));
})();

/** The wordmark's `BRIGA ` columns, drawn muted; `DEV` after them takes the brand color. */
const WORDMARK_SPLIT = 20;
/** The gap between the wordmark and the tagline or versions beside it. */
const SIDE_GAP = "   ";

/** Below this width the wordmark (31 columns plus its indent) gives way to the compact card. */
export const WIDE_MIN = 34;

const AMBER = [255, 183, 77] as const;
const CORAL = [255, 94, 98] as const;
const EMBLEM = ["╭───╮", "│ ◆ │", "╰───╯"] as const;
/** The compact card's text column: a one-column indent, the 5-column emblem, a 2-column gap. */
const CARD_TEXT = 8;

export interface HeaderDeps {
	visibleWidth: (text: string) => number;
	truncateToWidth: (text: string, width: number, ellipsis?: string) => string;
	accent: (text: string) => string;
	muted: (text: string) => string;
	dim: (text: string) => string;
	text: (text: string) => string;
}

export interface HeaderInput {
	version: string;
	piVersion: string;
	segments: readonly string[];
	/** Pi's compact key hints, one line. */
	hints: string;
	/** Pi's expanded key hints, one per line. */
	expandedHints: string;
	expanded: boolean;
	/** `truecolor`: the brand gradient in 24-bit color; `theme`: the theme's accent. */
	color: "truecolor" | "theme";
}

const rgb = ([r, g, b]: readonly number[], text: string) => `\x1b[38;2;${r};${g};${b}m${text}\x1b[39m`;
const mix = (t: number) => AMBER.map((from, i) => Math.round(from + (CORAL[i] - from) * t));

/** The header's lines for a terminal `width` columns wide; none is wider than `width`. */
export function renderHeader(input: HeaderInput, width: number, deps: HeaderDeps): string[] {
	const fit = (text: string, room: number) => (room <= 0 ? "" : deps.visibleWidth(text) <= room ? text : deps.truncateToWidth(text, room, "…"));
	const brand = (text: string, t = 0) => (input.color === "truecolor" ? rgb(mix(t), text) : deps.accent(text));
	const versions = deps.muted(`v${input.version} · pi ${input.piVersion}`);
	const info = input.segments.length > 0 ? deps.muted(input.segments.join("   ")) : "";
	const hints = (input.expanded ? input.expandedHints : input.hints).split("\n");
	const rows: string[] = [];

	if (width >= WIDE_MIN) {
		// The gradient runs across DEV's columns, so both rows show it.
		const dev = (text: string) =>
			input.color === "truecolor" ? [...text].map((ch, i, all) => rgb(mix(i / (all.length - 1)), ch)).join("") : deps.accent(text);
		const mark = WORDMARK.map((row) => ` ${deps.muted(row.slice(0, WORDMARK_SPLIT))}${dev(row.slice(WORDMARK_SPLIT))}`);
		const tagline = deps.dim(TAGLINE);
		const together = ` ${tagline}    ${versions}`;
		const beside = [`${mark[0]}${SIDE_GAP}${tagline}`, `${mark[1]}${SIDE_GAP}${versions}`];
		if (beside.every((row) => deps.visibleWidth(row) <= width)) rows.push(...beside);
		else {
			rows.push(...mark);
			if (deps.visibleWidth(together) <= width) rows.push(together);
			else rows.push(` ${fit(tagline, width - 1)}`, ` ${fit(versions, width - 1)}`);
		}
		if (info) rows.push("", ` ${fit(info, width - 1)}`);
		for (const line of hints) rows.push(` ${fit(line, width - 1)}`);
	} else {
		const room = width - CARD_TEXT;
		const card = (emblem: string, text: string) => ` ${brand(emblem)}  ${fit(text, room)}`;
		rows.push(card(EMBLEM[0], `${brand("brigadev")}  ${versions}`), card(EMBLEM[1], deps.dim(TAGLINE)), card(EMBLEM[2], info));
		for (const line of hints) rows.push(`${" ".repeat(CARD_TEXT)}${fit(line, room)}`);
	}
	// Pi's TUI treats a line wider than the terminal as a crash: cut every row, the card's prefix included.
	return rows.map((row) => (deps.visibleWidth(row) <= width ? row : deps.truncateToWidth(row, Math.max(0, width), "")));
}

/** Whether brigadev's header replaces Pi's: never in a subagent child, outside the TUI, with `ui.header: false`, or under `quietStartup: true`. */
export function shouldInstallHeader(state: { child: boolean; mode: string; uiHeader?: boolean; quietStartup?: boolean | "header" }): boolean {
	return !state.child && state.mode === "tui" && state.uiHeader !== false && state.quietStartup !== true;
}

export interface InfoInput {
	cwd: string;
	/** The git branch; unknown, failed, or a detached `HEAD` leaves it out. */
	branch?: string;
	defaultMode?: string;
	/** The effective profile's name, only when one is set. */
	profile?: string;
	env: NodeJS.ProcessEnv;
	homedir: string;
}

/** Each run of C0/C1 control characters as one space: a folder, branch, or path name must not drive the terminal. */
const plain = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");

/** The info line's segments at startup: repo and branch, yolo, profile, and the launcher home. */
export function infoSegments(input: InfoInput): string[] {
	return rawSegments(input).map(plain);
}

function rawSegments(input: InfoInput): string[] {
	const branch = input.branch?.trim();
	const segments = [`◆ ${basename(input.cwd)}${branch && branch !== "HEAD" ? ` ${branch}` : ""}`];
	if (input.defaultMode === "yolo") segments.push("🚀 yolo");
	if (input.profile) segments.push(`⚙ ${input.profile}`);
	const dirSetting = input.env.PI_CODING_AGENT_DIR?.trim();
	if (input.env[LAUNCHER_PACKAGE_ENV] && dirSetting) {
		const dir = resolve(dirSetting);
		const home = resolve(input.homedir);
		if (dir === resolve(brigadevHome(input.env, input.homedir), ".launcher", "agent")) segments.push("⌂ own home");
		else if (dir === resolve(home, ".pi", "agent")) segments.push("⌂ pi home");
		else segments.push(`⌂ ${dir.startsWith(home + sep) ? `~${dir.slice(home.length)}` : dir}`);
	}
	return segments;
}
