// startup-header S1, S2: the branded header's layout, when it installs, and its info segments. Pure: no Pi import.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { infoSegments, renderHeader, shouldInstallHeader, TAGLINE, WIDE_MIN, WORDMARK, type HeaderDeps, type HeaderInput } from "../lib/startup-header.ts";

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
	it("the wordmark is a 4-pixel block font in half blocks: 2 rows of 31 columns, indented one column, no leading blank line", () => {
		assert.deepEqual(WORDMARK, ["██▄ █▀█ ▀█▀ █▀▀ ▄▀█ █▀▄ ██▀ █ █", "█▄█ █▀▄ ▄█▄ █▄█ █▀█ █▄▀ █▄▄ ▀▄▀"]);
		for (const row of WORDMARK) assert.equal([...row].length, 31, row);
		const lines = renderHeader(input(), 100, deps);
		assert.notEqual(strip(lines[0]).trim(), "", "Pi already puts a Spacer above the header");
		for (let i = 0; i < 2; i++) assert.ok(strip(lines[i]).startsWith(` ${WORDMARK[i]}   `), strip(lines[i]));
	});

	it("BRIGA muted and DEV in the brand color; the tagline and the versions beside the wordmark; blank line; muted info; hints", () => {
		const lines = renderHeader(input(), 100, deps);
		const mark = (row: string) => `${paint(92)(row.slice(0, 20))}${paint(91)(row.slice(20))}`;
		assert.equal(lines[0], ` ${mark(WORDMARK[0])}   ${paint(93)(TAGLINE)}`);
		assert.equal(lines[1], ` ${mark(WORDMARK[1])}   ${paint(92)("v0.31.0 · pi 1.10.0")}`);
		assert.equal(lines[2], "");
		assert.equal(lines[3], ` ${paint(92)("◆ proj main   ⚙ economy")}`);
		assert.equal(strip(lines[4]), ` ${HINTS}`);
		assert.equal(lines.length, 5);
	});

	it("the side text needs 95 columns: beside at 95, under at 94", () => {
		assert.equal(strip(renderHeader(input(), 95, deps)[0]), ` ${WORDMARK[0]}   ${TAGLINE}`);
		assert.equal(strip(renderHeader(input(), 94, deps)[0]), ` ${WORDMARK[0]}`);
		const long = renderHeader(input({ version: "0.32.0-a-very-long-prerelease-name-that-is-wider-than-the-tagline" }), 100, deps);
		assert.equal(strip(long[0]), ` ${WORDMARK[0]}`, "a versions line wider than the tagline goes under too");
	});

	it("too narrow for the side text: tagline and versions go under the wordmark, on one line or wrapped", () => {
		const under = renderHeader(input(), 90, deps);
		assert.deepEqual(under.slice(0, 2).map(strip), WORDMARK.map((row) => ` ${row}`));
		assert.equal(under[2], ` ${paint(93)(TAGLINE)}    ${paint(92)("v0.31.0 · pi 1.10.0")}`);
		const wrapped = renderHeader(input(), 70, deps);
		assert.equal(wrapped[2], ` ${paint(93)(TAGLINE)}`);
		assert.equal(wrapped[3], ` ${paint(92)("v0.31.0 · pi 1.10.0")}`);
	});

	it("no segments: no info line and no blank line before it", () => {
		const lines = renderHeader(input({ segments: [] }), 100, deps);
		assert.equal(lines.length, 3);
		assert.equal(strip(lines[2]), ` ${HINTS}`);
	});

	it("expanded shows the expanded hints, one per line", () => {
		const lines = renderHeader(input({ expanded: true }), 100, deps);
		assert.deepEqual(lines.slice(4).map(strip), EXPANDED.split("\n").map((l) => ` ${l}`));
	});

	it("an over-wide hint line is truncated with …, never wrapped (width 64)", () => {
		const lines = renderHeader(input(), 64, deps);
		const hint = lines[lines.length - 1];
		assert.equal(visibleWidth(hint), 64);
		assert.ok(strip(hint).endsWith("…"), strip(hint));
		assert.equal(lines.filter((l) => strip(l).includes("ctrl+c")).length, 1);
	});
});

describe("renderHeader: compact card below 34 columns (S1)", () => {
	it("four row kinds at width 33, text from column 8, truncated with …", () => {
		assert.equal(WIDE_MIN, 34);
		const lines = renderHeader(input({ segments: ["◆ proj"] }), 33, deps).map(strip);
		assert.equal(lines.length, 4);
		assert.ok(lines[0].startsWith(" ╭───╮  brigadev  v0.31"), lines[0]);
		assert.ok(lines[1].startsWith(" │ ◆ │  one orchestrator"), lines[1]);
		assert.ok(lines[1].endsWith("…"), lines[1]);
		assert.equal(visibleWidth(lines[1]), 33);
		assert.equal(lines[2], " ╰───╯  ◆ proj");
		assert.ok(lines[3].startsWith("        esc interrupt"), lines[3]);
		assert.ok(lines[3].endsWith("…"));
	});

	it("no segments keeps the emblem's last row with empty text", () => {
		const lines = renderHeader(input({ segments: [] }), 33, deps).map(strip);
		assert.equal(lines[2].trimEnd(), " ╰───╯");
	});

	it("the emblem and the name use the brand color: accent under theme", () => {
		const first = renderHeader(input(), 33, deps)[0];
		assert.ok(first.includes(paint(91)("╭───╮")), first);
		assert.ok(first.includes(paint(91)("brigadev")), first);
	});
});

describe("renderHeader: colors and width (S1)", () => {
	it("truecolor: an amber→coral gradient across DEV, column by column; BRIGA stays muted", () => {
		const lines = renderHeader(input({ color: "truecolor" }), 100, deps);
		for (const line of lines.slice(0, 2)) {
			assert.ok(line.includes("\x1b[38;2;255;183;77m"), line);
			assert.ok(line.includes("\x1b[38;2;255;94;98m"), line);
			assert.equal(new Set(line.match(/38;2;[0-9;]+m/g)).size, 11, "one color per DEV column");
		}
		assert.ok(lines[0].startsWith(` ${paint(92)(WORDMARK[0].slice(0, 20))}`), lines[0]);
		assert.ok(renderHeader(input({ color: "truecolor" }), 33, deps)[0].includes("\x1b[38;2;255;183;77m╭───╮"));
	});

	it("theme: accent DEV and no 24-bit sequence anywhere", () => {
		for (const width of [100, 33]) {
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
