// startup-header S2, S3: the extension installs the branded header on session_start, fills in the branch after it, follows
// Pi's expand toggle and color mode, stays out where it must, and /brigadev:ui header on|off swaps it at once.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, beforeEach, describe, it } from "node:test";
import { createFakePi, type FakePi } from "./helpers/fake-pi.ts";
import { installPiStubs } from "./helpers/pi-stubs-loader.ts";

const root = join(import.meta.dirname, "..");
const agentDir = mkdtempSync(join(tmpdir(), "startup-header-"));
const saved = Object.entries(process.env).filter(([key]) => key.startsWith("BRIGADEV_") || key === "PI_CODING_AGENT_DIR");
let uninstall: () => void;
let header: typeof import("../extensions/startup-header.ts");
let shellBar: typeof import("../extensions/shell-bar.ts");
let tuiStub: { terminalColor: { mode: string } };

before(async () => {
	for (const [key] of saved) delete process.env[key];
	process.env.PI_CODING_AGENT_DIR = agentDir;
	uninstall = installPiStubs();
	header = await import("../extensions/startup-header.ts");
	shellBar = await import("../extensions/shell-bar.ts");
	tuiStub = (await import(pathToFileURL(join(root, "tests", "helpers", "pi-stubs", "pi-tui.ts")).href)) as typeof tuiStub;
});
after(() => {
	uninstall();
	delete process.env.PI_CODING_AGENT_DIR;
	delete process.env.BRIGADEV_CHILD;
	for (const [key, value] of saved) process.env[key] = value;
	rmSync(agentDir, { recursive: true, force: true });
});
beforeEach(() => {
	writeFileSync(join(agentDir, "brigadev.json"), "{}\n");
	tuiStub.terminalColor.mode = "256color";
	delete process.env.BRIGADEV_CHILD;
});

type Factory = (tui: unknown, theme: unknown) => { render(width: number): string[]; invalidate(): void; setExpanded?(expanded: boolean): void };

/** A Pi with `getSettings`, a git branch answer it controls, and a TUI-mode ctx that records `setHeader`. */
function harness(options: { quietStartup?: boolean | "header"; appearance?: "dark" | "light" } = {}) {
	const pi = createFakePi() as FakePi & { getSettings(): unknown };
	pi.getSettings = () => ({ quietStartup: options.quietStartup });
	let answer!: (branch: string) => void;
	const branch = new Promise<string>((resolve) => (answer = resolve));
	const execs: string[][] = [];
	pi.exec = async (command, args) => {
		execs.push([command, ...args]);
		return { stdout: `${await branch}\n`, stderr: "", code: 0, killed: false };
	};
	const headers: Array<Factory | undefined> = [];
	const notifications: string[] = [];
	const ctx = {
		cwd: "/work/proj",
		mode: "tui",
		hasUI: true,
		sessionManager: { getBranch: () => [] },
		ui: { setHeader: (factory: Factory | undefined) => void headers.push(factory), notify: (message: string) => void notifications.push(message), setFooter: () => {} },
	};
	let renders = 0;
	const tui = { requestRender: () => void (renders += 1) };
	const theme = { fg: (_tone: string, text: string) => text, appearance: options.appearance ?? "dark" };
	const mount = (factory: Factory | undefined) => factory!(tui, theme);
	return { pi, ctx, headers, execs, notifications, answer, mount, renders: () => renders };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("the startup header extension (S2)", () => {
	it("installs at once on session_start, then the branch arrives and re-renders once", async () => {
		const h = harness();
		header.default(h.pi as never);
		await h.pi.fire("session_start", { reason: "startup" }, h.ctx);
		assert.equal(h.headers.length, 1, "setHeader ran before git answered");
		assert.deepEqual(h.execs, [["git", "rev-parse", "--abbrev-ref", "HEAD"]]);
		const component = h.mount(h.headers[0]);
		const before = component.render(200).join("\n");
		assert.ok(before.includes("██▄ █▀█ ▀█▀ █▀▀ ▄▀█"), before);
		const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
		assert.ok(before.includes(`v${version} · pi `), before);
		assert.ok(before.includes("◆ proj"), before);
		assert.ok(!before.includes("◆ proj feat/x"));
		h.answer("feat/x");
		await flush();
		assert.equal(h.renders(), 1);
		assert.ok(component.render(200).join("\n").includes("◆ proj feat/x"));
	});

	it("git failing, exiting non-zero, or on a detached HEAD leaves the branch out and never re-renders (R3-002)", async () => {
		const cases: Array<FakePi["exec"]> = [
			async () => {
				throw new Error("no git");
			},
			async () => ({ stdout: "main\n", stderr: "", code: 128, killed: false }),
			async () => ({ stdout: "HEAD\n", stderr: "", code: 0, killed: false }),
		];
		for (const exec of cases) {
			const h = harness();
			h.pi.exec = exec;
			header.installStartupHeader(h.pi as never, h.ctx as never);
			const component = h.mount(h.headers[0]);
			await flush();
			assert.equal(h.renders(), 0);
			const text = component.render(200).join("\n");
			assert.ok(text.includes("◆ proj") && !text.includes("◆ proj main") && !text.includes("◆ proj HEAD"), text);
		}
	});

	it("a late branch after /brigadev:ui header off sets no header back (Pi's stays)", async () => {
		const h = harness();
		header.installStartupHeader(h.pi as never, h.ctx as never);
		h.mount(h.headers[0]);
		writeFileSync(join(agentDir, "brigadev.json"), JSON.stringify({ ui: { header: false } }));
		header.installStartupHeader(h.pi as never, h.ctx as never);
		assert.equal(h.headers.at(-1), undefined, "Pi's header is back");
		h.answer("feat/x");
		await flush();
		assert.equal(h.headers.length, 2, "the late answer set no header");
	});

	it("setExpanded(true) switches to the expanded hints", async () => {
		const h = harness();
		await header.installStartupHeader(h.pi as never, h.ctx as never);
		const component = h.mount(h.headers[0]);
		const compact = component.render(200).join("\n");
		assert.ok(compact.includes("app.tools.expand more"), compact);
		component.setExpanded!(true);
		const expanded = component.render(200).join("\n");
		assert.ok(expanded.includes("app.thinking.cycle to cycle thinking level"), expanded);
		assert.ok(expanded.includes("Pi can explain its own features"), expanded);
		assert.ok(!expanded.includes("app.tools.expand more"));
	});

	it("info: yolo from brigadev.json defaultMode, no profile segment without profiles", async () => {
		writeFileSync(join(agentDir, "brigadev.json"), JSON.stringify({ defaultMode: "yolo" }));
		const h = harness();
		await header.installStartupHeader(h.pi as never, h.ctx as never);
		const text = h.mount(h.headers[0]).render(200).join("\n");
		assert.ok(text.includes("◆ proj   🚀 yolo"), text);
		assert.ok(!text.includes("⚙"), text);
	});

	it("quietStartup true, a child session, and ui.header false pass undefined; quietStartup \"header\" installs", async () => {
		const quiet = harness({ quietStartup: true });
		await header.installStartupHeader(quiet.pi as never, quiet.ctx as never);
		assert.deepEqual(quiet.headers, [undefined]);
		const kept = harness({ quietStartup: "header" });
		await header.installStartupHeader(kept.pi as never, kept.ctx as never);
		assert.equal(typeof kept.headers[0], "function");
		process.env.BRIGADEV_CHILD = "1";
		const child = harness();
		await header.installStartupHeader(child.pi as never, child.ctx as never);
		assert.deepEqual(child.headers, [undefined]);
		delete process.env.BRIGADEV_CHILD;
		writeFileSync(join(agentDir, "brigadev.json"), JSON.stringify({ ui: { header: false } }));
		const off = harness();
		await header.installStartupHeader(off.pi as never, off.ctx as never);
		assert.deepEqual(off.headers, [undefined]);
	});

	it("24-bit gradient only for a truecolor terminal with a dark theme", async () => {
		const render = async (mode: string, appearance: "dark" | "light") => {
			tuiStub.terminalColor.mode = mode;
			const h = harness({ appearance });
			await header.installStartupHeader(h.pi as never, h.ctx as never);
			return h.mount(h.headers[0]).render(200).join("\n");
		};
		assert.ok((await render("truecolor", "dark")).includes("38;2"));
		assert.ok(!(await render("256color", "dark")).includes("38;2"));
		assert.ok(!(await render("truecolor", "light")).includes("38;2"));
	});
});

describe("/brigadev:ui header on|off (S3)", () => {
	it("off restores Pi's header at once, on installs brigadev's, and both save the setting", async () => {
		const h = harness();
		shellBar.default(h.pi as never);
		const command = h.pi.commands.get("brigadev:ui");
		assert.ok(command.getArgumentCompletions("header").some((item: { value: string }) => item.value === "header off"));
		await command.handler("header off", h.ctx);
		assert.deepEqual(h.headers, [undefined]);
		assert.equal(JSON.parse(readFileSync(join(agentDir, "brigadev.json"), "utf8")).ui.header, false);
		await command.handler("header on", h.ctx);
		assert.equal(typeof h.headers[1], "function");
		assert.equal(JSON.parse(readFileSync(join(agentDir, "brigadev.json"), "utf8")).ui.header, true);
		assert.deepEqual(h.notifications, ["brigadev header off", "brigadev header on"]);
	});
});
