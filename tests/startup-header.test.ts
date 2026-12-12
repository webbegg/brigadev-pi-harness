// startup-header S1, S2: the branded header's layout, when it installs, and its info segments. Pure: no Pi import.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { infoSegments, renderHeader, shouldInstallHeader, TAGLINE, WORDMARK, type HeaderDeps, type HeaderInput } from "../lib/startup-header.ts";

// Zero-width markers the stub measure strips, like real ANSI: accent 91, muted 92, dim 93, text 94.
const ANSI = /\x1b\[[0-9;]*m/g;
const strip = (s: string) => s.replace(ANSI, "");
// Emoji take 2 columns, as in pi-tui.
const visibleWidth = (s: string) => [...strip(s)].reduce((n, ch) => n + (/\p{Extended_Pictographic}/u.test(ch) ? 2 : 1), 0);
/** Keeps escapes, cuts visible characters, appends the ellipsis inside the width. */
function truncateToWidth(text: string, max: number, ellipsis = "..."): string {
	if (visibleWidth(text) <= max) return text;
	const room = Math.max(0, max - visibleWidth(ellipsis));
	let out = "";
	let seen = 0;
	for (const token of text.match(/\x1b\[[0-9;]*m|[\s\S]/gu) ?? []) {
		if (token.startsWith("\x1b")) out += token;
		else if (seen + visibleWidth(token) <= room) {
			out += token;
			seen += visibleWidth(token);
		}
	}
	return max - room > 0 && visibleWidth(ellipsis) <= max ? `${out}${ellipsis}` : out;
}
const paint = (code: number) => (s: string) => `\x1b[${code}m${s}\x1b[39m`;
const deps: HeaderDeps = { visibleWidth, truncateToWidth, accent: paint(91), muted: paint(92), dim: paint(93), text: paint(94) };

const HINTS = "esc interrupt · ctrl+c/ctrl+d clear/exit · / commands · ! bash · ctrl+o more";
const EXPANDED = "esc to interrupt\nctrl+c to clear\n/ for commands\nPi can explain its own features.";
const input = (over: Partial<HeaderInput> = {}): HeaderInput => ({
	version: "0.31.0",
	piVersion: "1.10.0",
	segments: ["◆ proj main", "⚙ economy"],
	hints: HINTS,
	expandedHints: EXPANDED,
	expanded: false,
	color: "theme",
	...over,
});

describe("renderHeader: wide layout (S1)", () => {
	it("the wordmark is 6 rows of 61 columns, indented one column, with no leading blank line", () => {
		assert.equal(WORDMARK.length, 6);
		for (const row of WORDMARK) assert.equal([...row].length, 61, row);
		const lines = renderHeader(input(), 100, deps);
		assert.notEqual(strip(lines[0]).trim(), "", "Pi already puts a Spacer above the header");
		for (let i = 0; i < 6; i++) assert.equal(strip(lines[i]), ` ${WORDMARK[i]}`);
		assert.ok(strip(lines[0]).startsWith(" ██████╗ ██████╗ ██╗ ██████╗"), strip(lines[0]));
	});

	it("tagline then versions on one line; blank line; muted info; hints", () => {
		const lines = renderHeader(input(), 100, deps);
		assert.equal(lines[6], ` ${paint(93)(TAGLINE)}    ${paint(92)("v0.31.0 · pi 1.10.0")}`);
		assert.equal(lines[7], "");
		assert.equal(lines[8], ` ${paint(92)("◆ proj main   ⚙ economy")}`);
		assert.equal(strip(lines[9]), ` ${HINTS}`);
		assert.equal(lines.length, 10);
	});

	it("the versions wrap under the tagline when the line does not fit", () => {
		const lines = renderHeader(input(), 70, deps);
		assert.equal(lines[6], ` ${paint(93)(TAGLINE)}`);
		assert.equal(lines[7], ` ${paint(92)("v0.31.0 · pi 1.10.0")}`);
	});

	it("no segments: no info line and no blank line before it", () => {
		const lines = renderHeader(input({ segments: [] }), 100, deps);
		assert.equal(lines.length, 8);
		assert.equal(strip(lines[7]), ` ${HINTS}`);
	});

	it("expanded shows the expanded hints, one per line", () => {
		const lines = renderHeader(input({ expanded: true }), 100, deps);
		assert.deepEqual(lines.slice(9).map(strip), EXPANDED.split("\n").map((l) => ` ${l}`));
	});

	it("an over-wide hint line is truncated with …, never wrapped (width 64)", () => {
		const lines = renderHeader(input(), 64, deps);
		const hint = lines[lines.length - 1];
		assert.equal(visibleWidth(hint), 64);
		assert.ok(strip(hint).endsWith("…"), strip(hint));
		assert.equal(lines.filter((l) => strip(l).includes("ctrl+c")).length, 1);
	});
});

describe("renderHeader: compact card below 64 columns (S1)", () => {
	it("four row kinds at width 50, text from column 8, truncated with …", () => {
		const lines = renderHeader(input(), 50, deps).map(strip);
		assert.equal(lines.length, 4);
		assert.equal(lines[0], " ╭───╮  brigadev  v0.31.0 · pi 1.10.0");
		assert.ok(lines[1].startsWith(" │ ◆ │  one orchestrator"), lines[1]);
		assert.ok(lines[1].endsWith("…"), lines[1]);
		assert.equal(visibleWidth(lines[1]), 50);
		assert.equal(lines[2], " ╰───╯  ◆ proj main   ⚙ economy");
		assert.ok(lines[3].startsWith("        esc interrupt"), lines[3]);
		assert.ok(lines[3].endsWith("…"));
	});

	it("no segments keeps the emblem's last row with empty text", () => {
		const lines = renderHeader(input({ segments: [] }), 50, deps).map(strip);
		assert.equal(lines[2].trimEnd(), " ╰───╯");
	});

	it("the emblem and the name use the brand color: accent under theme", () => {
		const first = renderHeader(input(), 50, deps)[0];
		assert.ok(first.includes(paint(91)("╭───╮")), first);
		assert.ok(first.includes(paint(91)("brigadev")), first);
	});
});

describe("renderHeader: colors and width (S1)", () => {
	it("truecolor: an amber→coral gradient over the wordmark rows", () => {
		const lines = renderHeader(input({ color: "truecolor" }), 100, deps);
		assert.ok(lines[0].includes("\x1b[38;2;255;183;77m"), lines[0]);
		assert.ok(lines[5].includes("\x1b[38;2;255;94;98m"), lines[5]);
		assert.notEqual(lines[2].match(/38;2;[0-9;]+m/)?.[0], lines[0].match(/38;2;[0-9;]+m/)?.[0]);
		assert.ok(renderHeader(input({ color: "truecolor" }), 50, deps)[0].includes("\x1b[38;2;255;183;77m╭───╮"));
	});

	it("theme: accent rows and no 24-bit sequence anywhere", () => {
		for (const width of [100, 50]) {
			const lines = renderHeader(input(), width, deps);
			assert.ok(lines.every((l) => !l.includes("38;2")));
		}
		assert.ok(renderHeader(input(), 100, deps)[0].includes("\x1b[91m"));
	});

	it("no line is wider than the terminal, for widths 1–200, both layouts and modes, expanded or not", () => {
		for (let width = 1; width <= 200; width++) {
			for (const over of [{}, { color: "truecolor" as const }, { expanded: true }, { segments: [] }, { segments: ["◆ proj main", "🚀 yolo", "⚙ economy", "⌂ own home"] }]) {
				for (const line of renderHeader(input(over), width, deps)) assert.ok(visibleWidth(line) <= width, `width ${width}: ${JSON.stringify(strip(line))}`);
			}
		}
	});
});

describe("shouldInstallHeader (S2)", () => {
	const base = { child: false, mode: "tui", uiHeader: undefined, quietStartup: undefined };
	it("installs in a tui session by default and with quietStartup: \"header\"", () => {
		assert.equal(shouldInstallHeader(base), true);
		assert.equal(shouldInstallHeader({ ...base, quietStartup: "header" }), true);
		assert.equal(shouldInstallHeader({ ...base, quietStartup: false, uiHeader: true }), true);
	});
	it("skips a child, a non-tui mode, ui.header false, and quietStartup true", () => {
		assert.equal(shouldInstallHeader({ ...base, child: true }), false);
		for (const mode of ["print", "json", "rpc"]) assert.equal(shouldInstallHeader({ ...base, mode }), false, mode);
		assert.equal(shouldInstallHeader({ ...base, uiHeader: false }), false);
		assert.equal(shouldInstallHeader({ ...base, quietStartup: true }), false);
	});
});

describe("infoSegments (S2)", () => {
	const homedir = "/home/u";
	const seg = (over: Partial<Parameters<typeof infoSegments>[0]> = {}) => infoSegments({ cwd: "/work/proj", env: {}, homedir, ...over });

	it("repo and branch first; the branch is left out when unknown or a detached HEAD", () => {
		assert.deepEqual(seg({ branch: "main" }), ["◆ proj main"]);
		assert.deepEqual(seg(), ["◆ proj"]);
		assert.deepEqual(seg({ branch: "HEAD" }), ["◆ proj"]);
	});

	it("yolo only for defaultMode yolo, then the profile, in that order", () => {
		assert.deepEqual(seg({ branch: "b", defaultMode: "yolo", profile: "economy" }), ["◆ proj b", "🚀 yolo", "⚙ economy"]);
		assert.deepEqual(seg({ defaultMode: "default", profile: "economy" }), ["◆ proj", "⚙ economy"]);
	});

	it("control characters in a folder, branch, profile, or path never reach the terminal (R1-001)", () => {
		const env = { BRIGADEV_LAUNCHER_PACKAGE: "1", PI_CODING_AGENT_DIR: "/opt/a\x1b]0;pwned\x07b" };
		const segments = infoSegments({ cwd: "/work/pro\x1b[2Jj\nx", branch: "ma\x1bin", profile: "ec\x07o", env, homedir });
		for (const segment of segments) assert.doesNotMatch(segment, /[\u0000-\u001f\u007f-\u009f]/, JSON.stringify(segment));
		assert.equal(segments[0], "◆ pro [2Jj x ma in");
	});

	it("the home segment needs both launcher variables, compares resolved paths, and writes the home as ~", () => {
		const env = (dir: string | undefined, extra: Record<string, string> = {}) => ({ BRIGADEV_LAUNCHER_PACKAGE: "1", ...(dir === undefined ? {} : { PI_CODING_AGENT_DIR: dir }), ...extra });
		assert.deepEqual(seg({ env: env("/home/u/.brigadev/.launcher/agent/") }).at(-1), "⌂ own home", "a trailing slash");
		assert.deepEqual(seg({ env: env("/srv/b/.launcher/agent", { BRIGADEV_HOME: "/srv/b" }) }).at(-1), "⌂ own home", "BRIGADEV_HOME");
		assert.deepEqual(seg({ env: env("/home/u/.pi/agent") }).at(-1), "⌂ pi home");
		assert.deepEqual(seg({ env: env("/home/u/agents/x") }).at(-1), "⌂ ~/agents/x");
		assert.deepEqual(seg({ env: env("/opt/agent") }).at(-1), "⌂ /opt/agent");
		assert.deepEqual(seg({ env: env(undefined) }), ["◆ proj"], "PI_CODING_AGENT_DIR unset");
		assert.deepEqual(seg({ env: { PI_CODING_AGENT_DIR: "/home/u/.pi/agent" } }), ["◆ proj"], "not launched by brigadev");
	});
});
