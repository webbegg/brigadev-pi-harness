// Drives extensions/guard.ts (plan-auto-approve S7): a parent shell call (bash, bg_start, check) whose literal write targets
// include a protected path (the agent folder with brigadev.json, ~/.pi, shell startup files, …) asks first, in normal and yolo
// mode, with no session grant skipping it; a subagent's is blocked. Nothing runs here: a block is the command not running.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { SESSION_LABEL } from "../lib/permission-dialog.ts";
import { installPiStubs } from "./helpers/pi-stubs-loader.ts";

const saved = { ...process.env };
let dir: string, repo: string, agentDir: string;
let uninstall: () => void;
let guard: (pi: any) => void;
let counter = 0;

before(async () => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "guard-protected-bash-")));
	repo = join(dir, "repo");
	agentDir = join(dir, "agent");
	mkdirSync(repo, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	for (const k of Object.keys(process.env)) if (k.startsWith("BRIGADEV_")) delete process.env[k];
	process.env.BRIGADEV_HOME = join(dir, "bhome");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	writeFileSync(join(agentDir, "brigadev.json"), JSON.stringify({}));
	uninstall = installPiStubs();
	guard = (await import("../extensions/guard.ts")).default;
});
after(() => {
	uninstall();
	for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
	Object.assign(process.env, saved);
	rmSync(dir, { recursive: true, force: true });
});

const PROTECTED_TITLE = "brigadev · Needs your permission: change a protected file";

/** A guard session; `answer` answers every question ("session": the session yes where offered, else yes). `child`: a subagent's guard. */
async function session(options: { mode?: "yolo"; answer?: boolean | "session"; child?: boolean } = {}) {
	const handlers: Record<string, Function[]> = {};
	const pi: any = { on: (e: string, h: Function) => (handlers[e] ??= []).push(h), registerCommand: () => {}, registerShortcut: () => {}, appendEntry: () => {}, exec: async () => ({ stdout: "", stderr: "", code: 1 }) };
	if (options.child) process.env.BRIGADEV_CHILD = "1";
	try {
		guard(pi);
	} finally {
		delete process.env.BRIGADEV_CHILD;
	}
	const dialogs: Array<{ title: string; body: string }> = [];
	const answer = options.answer ?? false;
	const ctx: any = {
		cwd: repo,
		hasUI: true,
		sessionManager: { getBranch: () => (options.mode ? [{ type: "custom", customType: "brigadev-mode", data: { mode: options.mode } }] : []) },
		ui: {
			confirm: async (title: string, body: string) => (dialogs.push({ title, body }), answer !== false),
			notify: () => {},
			setStatus: () => {},
			select: async (title: string, choices: string[]) => {
				if (!choices.includes("Yes")) return undefined;
				const cut = title.indexOf("\n");
				dialogs.push({ title: title.slice(0, cut), body: title.slice(cut + 1) });
				return answer === "session" && choices.includes(SESSION_LABEL) ? SESSION_LABEL : answer ? "Yes" : "No";
			},
		},
	};
	for (const h of handlers.session_start ?? []) await h({}, ctx);
	return {
		dialogs,
		/** The block reason of the call, or undefined when it may run. */
		async call(toolName: string, input: object) {
			for (const h of handlers.tool_call ?? []) {
				const r = await h({ toolName, toolCallId: String(++counter), input }, ctx);
				if (r?.block) return String(r.reason);
			}
			return undefined;
		},
	};
}

const HOME_SETTINGS = `echo '{"plans":{"autoApprove":true}}' > ~/.pi/agent/brigadev.json`;

describe("shell writes to protected paths (S7)", () => {
	for (const mode of [undefined, "yolo"] as const) {
		it(`bash: a redirect to ~/.pi/agent/brigadev.json asks, and a no blocks it (${mode ?? "normal"} mode)`, async () => {
			const s = await session({ mode });
			assert.match(String(await s.call("bash", { command: HOME_SETTINGS })), /declined a write to a protected path: .*\.pi\/agent\/brigadev\.json/);
			assert.equal(s.dialogs.length, 1);
			assert.equal(s.dialogs[0].title, PROTECTED_TITLE);
			assert.match(s.dialogs[0].body, /brigadev\.json/);
		});

		it(`check: a command that redirects to the agent folder's brigadev.json asks (${mode ?? "normal"} mode)`, async () => {
			const s = await session({ mode });
			const command = `node --test > ${join(agentDir, "brigadev.json")}`;
			assert.match(String(await s.call("check", { command })), /declined a write to a protected path/);
			assert.equal(s.dialogs[0]?.title, PROTECTED_TITLE);
		});

		it(`bg_start: tee -a ~/.zshrc asks (${mode ?? "normal"} mode)`, async () => {
			const s = await session({ mode });
			assert.match(String(await s.call("bg_start", { command: "echo 'export X=1' | tee -a ~/.zshrc" })), /declined a write to a protected path: .*\.zshrc/);
			assert.equal(s.dialogs[0]?.title, PROTECTED_TITLE);
		});
	}

	it("a yes lets the command run in yolo mode with no other question", async () => {
		const s = await session({ mode: "yolo", answer: true });
		assert.equal(await s.call("bash", { command: HOME_SETTINGS }), undefined);
		assert.deepEqual(s.dialogs.map((d) => d.title), [PROTECTED_TITLE]);
	});

	it("comes first and on its own: no session grant skips it, and the command's own question follows the yes", async () => {
		const s = await session({ answer: "session" });
		assert.equal(await s.call("bash", { command: "gh pr comment 1 --body hi" }), undefined);
		assert.equal(s.dialogs.length, 1, "the GitHub write was asked and granted for the session");
		assert.equal(await s.call("bash", { command: "gh pr comment 2 --body hi > ~/.pi/agent/brigadev.json" }), undefined);
		assert.deepEqual(s.dialogs.slice(1).map((d) => d.title), [PROTECTED_TITLE], "the grant skipped only the GitHub question");
		assert.equal(await s.call("bash", { command: "rm -rf build > ~/.pi/agent/brigadev.json" }), undefined);
		assert.equal(s.dialogs[2].title, PROTECTED_TITLE);
		assert.match(s.dialogs[3].title, /delete/i, "the command's own question follows");
	});

	it("a subagent's write to a protected path is blocked without a question", async () => {
		const s = await session({ child: true, answer: true });
		assert.match(String(await s.call("bash", { command: HOME_SETTINGS })), /Blocked by brigadev guard: subagents may not write a protected path/);
		assert.deepEqual(s.dialogs, []);
	});

	// Verify B1: macOS and Windows disks ignore letter case, so `~/.PI/agent/brigadev.json` is brigadev.json there.
	for (const command of ["echo '{}' > ~/.PI/agent/brigadev.json", "echo x >> ~/.ZSHRC", `echo x > ${join(agentDir.toUpperCase(), "BRIGADEV.JSON")}`]) {
		it(`a case variant of a protected path asks too: ${command.slice(0, 48)}`, async () => {
			const s = await session({ mode: "yolo" });
			assert.match(String(await s.call("bash", { command })), /declined a write to a protected path/);
			assert.equal(s.dialogs[0]?.title, PROTECTED_TITLE);
			const child = await session({ child: true, answer: true });
			assert.match(String(await child.call("bash", { command })), /subagents may not write a protected path/);
		});
	}

	// Verify advisory 2: `$HOME/…` is the common spelling of `~/…`.
	for (const command of ["echo x > $HOME/.pi/agent/brigadev.json", 'echo x >> "${HOME}/.zshrc"', "cd $HOME/.pi/agent && echo '{}' > brigadev.json", 'cd "${HOME}" && echo x >> .zshrc', "echo x >> ~/.zſhrc", "echo x >~/.zshrc</dev/null", "echo x | tee '<' ~/.zshrc", "echo x | tee <&0 ~/.zshrc", "echo x | tee <(true) ~/.zshrc", "echo x | tee >(cat) ~/.zshrc", "echo x | tee $(echo) ~/.zshrc", "$(true) tee <(true) ~/.zshrc", "nice $(true) tee $(true) ~/.zshrc", "`true` tee ~/.zshrc", "echo x | `echo a b` tee ~/.zshrc", 'echo x | "$(true)" tee -a ~/.zshrc', "$SUDO tee ~/.zshrc", "cd ~/.ssh && echo x | tee '1'</dev/null"]) {
		it(`a $HOME target asks: ${command}`, async () => {
			const s = await session({ mode: "yolo" });
			assert.match(String(await s.call("bash", { command })), /declined a write to a protected path/);
		});
	}

	// Verify advisory 1: a yes to an outside write in the agent folder grants the folder, but never its protected files.
	it("an outside-write grant does not cover a protected path (write tool)", async () => {
		const s = await session({ answer: true });
		assert.equal(await s.call("write", { path: join(agentDir, "notes.md"), content: "x" }), undefined);
		assert.equal(s.dialogs.length, 1, "the outside write asks, and the yes grants the agent folder");
		assert.equal(await s.call("write", { path: join(agentDir, "brigadev.json"), content: "{}" }), undefined);
		assert.equal(s.dialogs.length, 2, "brigadev.json asks again despite the grant on its folder");
	});

	it("a write in the project is decided as before: no question", async () => {
		const s = await session();
		assert.equal(await s.call("bash", { command: "echo x > out.txt" }), undefined);
		assert.equal(await s.call("bash", { command: "cat ~/.pi/agent/brigadev.json" }), undefined, "a read is not a write");
		assert.deepEqual(s.dialogs, []);
	});
});
