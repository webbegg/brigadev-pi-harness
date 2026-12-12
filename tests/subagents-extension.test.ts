// extensions/subagents.ts loaded for real, against recording fakes of Pi's API (tests/helpers). Pi's runtime packages are
// stubbed by a test-only module loader; children are a fake `pi --mode json` script, never real Pi.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { repoDocsDir } from "../lib/repo-docs.ts";
import { newRunId, runsDir } from "../lib/run-artifacts.ts";
import { createFakeCtx, createFakePi, type FakeCtx, type FakePi } from "./helpers/fake-pi.ts";
import { installPiStubs } from "./helpers/pi-stubs-loader.ts";

const DAY = 86_400_000;
const FAKE_CHILD = path.join(import.meta.dirname, "helpers", "fake-pi-json.mjs");

let root: string;
let cwd: string;
let savedEnv: NodeJS.ProcessEnv;
let savedArgv1: string | undefined;
let uninstall: () => void;
let extension: (pi: any) => void;

before(async () => {
	// The extension is inert in a child session (BRIGADEV_CHILD=1), and the writer that runs this test is one: start from no BRIGADEV_* at all.
	savedEnv = { ...process.env };
	for (const key of Object.keys(process.env)) if (key.startsWith("BRIGADEV_")) delete process.env[key];
	root = fs.mkdtempSync(path.join(os.tmpdir(), "brigadev-ext-"));
	cwd = path.join(root, "proj");
	fs.mkdirSync(cwd);
	process.env.BRIGADEV_HOME = path.join(root, "home");
	process.env.PI_CODING_AGENT_DIR = path.join(root, "pi-agent");
	uninstall = installPiStubs();
	extension = (await import("../extensions/subagents.ts")).default;
});

after(() => {
	uninstall();
	for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
	Object.assign(process.env, savedEnv);
	if (savedArgv1 !== undefined) process.argv[1] = savedArgv1;
	fs.rmSync(root, { recursive: true, force: true });
});

const load = (options: { hasUI?: boolean; idle?: boolean } = {}): { pi: FakePi; ctx: FakeCtx } => {
	const pi = createFakePi();
	extension(pi);
	return { pi, ctx: createFakeCtx({ cwd, ...options }) };
};
const docsRuns = () => runsDir(repoDocsDir(cwd));
const text = (result: { content: Array<{ text: string }> }) => result.content.map((c) => c.text).join("\n");

describe("registration", () => {
	it("registers the subagent tool and the read-only viewer, nothing async", () => {
		const { pi } = load();
		assert.deepEqual([...pi.tools.keys()], ["subagent"]);
		assert.ok(pi.commands.has("brigadev:runs"));
		assert.ok(pi.commands.has("brigadev:agents"));
		assert.ok(!pi.commands.has("btw"));
		assert.deepEqual([...pi.shortcuts.keys()].sort(), ["alt+a", "ctrl+shift+a"]);
		assert.equal(pi.renderers.size, 0, "no result message is ever injected into the conversation");
		for (const event of ["session_start", "session_shutdown", "before_agent_start"]) assert.ok(pi.handlers.has(event), event);
		assert.ok(!pi.handlers.has("agent_settled"), "no idle delivery");
	});

	it("registers nothing in a child session", () => {
		process.env.BRIGADEV_CHILD = "1";
		try {
			const { pi } = load();
			assert.equal(pi.tools.size, 0);
			assert.equal(pi.handlers.size, 0);
		} finally {
			delete process.env.BRIGADEV_CHILD;
		}
	});
});

describe("tool schema", () => {
	it("subagent: the launch fields and parallel tasks, no async flag, every field optional", () => {
		const schema = load().pi.tool("subagent").parameters;
		assert.deepEqual(Object.keys(schema.properties).sort(), ["agent", "allowedEditSurfaces", "cwd", "featureDoc", "reason", "skills", "task", "tasks"]);
		assert.equal(schema.required, undefined, "single and parallel calls share one schema; every field is optional");
	});
});

describe("sync launches end to end (fake JSON child)", () => {
	const withFakeChild = async (body: (h: { pi: FakePi; ctx: FakeCtx }) => Promise<void>) => {
		fs.rmSync(repoDocsDir(cwd), { recursive: true, force: true });
		// The extension's own `piInvocation` runs process.argv[1] with node: that script is the fake child.
		savedArgv1 = process.argv[1];
		process.argv[1] = FAKE_CHILD;
		const h = load({ hasUI: true, idle: true });
		try {
			await h.pi.fire("session_start", { reason: "startup" }, h.ctx);
			await body(h);
		} finally {
			await h.pi.fire("session_shutdown", {}, h.ctx);
			process.argv[1] = savedArgv1;
		}
	};

	it("a single launch returns the child's answer when it ends, and saves its run folder", { timeout: 60_000 }, async () => {
		await withFakeChild(async ({ pi, ctx }) => {
			const result = await pi.tool("subagent").execute("t", { agent: "brigadev-explore", task: "alpha", reason: "independent units" }, undefined, undefined, ctx);
			assert.notEqual(result.isError, true, text(result));
			const [folder] = fs.readdirSync(docsRuns());
			assert.equal(text(result), `alpha\nsmall result\n\nFull result: ${path.join(docsRuns(), folder, "result.json")}`);
			assert.equal(result.details.results[0].exitCode, 0);
			assert.equal(fs.readdirSync(docsRuns()).length, 1, "one run folder");
			assert.equal(pi.messages.length, 0, "nothing is delivered later: the call itself returned the result");
		});
	});

	it("S12: a long answer reaches the parent compacted, names the saved result, and the full text is in the run folder", { timeout: 60_000 }, async () => {
		await withFakeChild(async ({ pi, ctx }) => {
			// The fake child answers with the first line of the task, then "small result".
			const long = `HEAD${"a".repeat(40_000)}`;
			const result = await pi.tool("subagent").execute("t", { agent: "brigadev-explore", task: long, reason: "independent units" }, undefined, undefined, ctx);
			const [folder] = fs.readdirSync(docsRuns());
			const full = path.join(docsRuns(), folder, "result.json");
			assert.ok(text(result).length < 9_000, `tool result is ${text(result).length} chars`);
			assert.match(text(result), /^HEAD/);
			assert.match(text(result), /small result/);
			assert.match(text(result), /chars omitted/);
			assert.ok(text(result).endsWith(`Full result: ${full}`));
			const saved = JSON.parse(fs.readFileSync(full, "utf8"));
			assert.ok(saved.output.length > 40_000, "the full text is saved");
			assert.ok(saved.finalText.length > 40_000);
			assert.ok(result.details.results[0].messages.length > 0, "details keep the full run for the viewer");
		});
	});

	it("parallel tasks run together and come back in one result", { timeout: 60_000 }, async () => {
		await withFakeChild(async ({ pi, ctx }) => {
			const tasks = ["alpha", "beta"].map((task) => ({ agent: "brigadev-explore", task, reason: "independent units" }));
			const result = await pi.tool("subagent").execute("t", { tasks }, undefined, undefined, ctx);
			assert.match(text(result), /^Parallel: 2\/2 succeeded/);
			assert.match(text(result), /alpha\nsmall result/);
			assert.match(text(result), /beta\nsmall result/);
			assert.equal(fs.readdirSync(docsRuns()).length, 2);
			assert.equal(text(result).split("Full result: ").length, 3, "each section names its saved result");
		});
	});

	it("a rate-limited model is reported as a failure that names the limit, with no retry on another model", { timeout: 60_000 }, async () => {
		await withFakeChild(async ({ pi, ctx }) => {
			const result = await pi.tool("subagent").execute("t", { agent: "brigadev-explore", task: "LIMIT please", reason: "independent units" }, undefined, undefined, ctx);
			assert.equal(result.isError, true);
			assert.match(text(result), /^Agent error: 429 rate limit exceeded/);
			assert.match(text(result), /Warnings: brigadev-explore: .* hit a quota or rate limit\. No other model was tried/);
			assert.equal(fs.readdirSync(docsRuns()).length, 1, "a single run, not a chain");
			assert.deepEqual(pi.entries, [], "no fallback record");
		});
	});

	it("an unknown agent is rejected before anything starts", async () => {
		const { pi, ctx } = load();
		const result = await pi.tool("subagent").execute("t", { agent: "nope", task: "x", reason: "independent units" }, undefined, undefined, ctx);
		assert.equal(result.isError, true);
		assert.match(text(result), /Launch rejected/);
	});
});

describe("session_start run-folder pruning", () => {
	const makeRun = (name: string) => {
		fs.mkdirSync(path.join(docsRuns(), name), { recursive: true });
		fs.writeFileSync(path.join(docsRuns(), name, "result.json"), "{}");
	};
	const reset = () => fs.rmSync(repoDocsDir(cwd), { recursive: true, force: true });
	const old = () => newRunId("scout", Date.now() - 30 * DAY, () => "aaaaaa");
	const fresh = () => newRunId("scout", Date.now() - DAY, () => "bbbbbb");

	it("removes a run folder older than 14 days and keeps the recent one and foreign entries", async () => {
		reset();
		const [oldId, freshId] = [old(), fresh()];
		makeRun(oldId);
		makeRun(freshId);
		fs.mkdirSync(path.join(docsRuns(), "not-a-run-id"));
		fs.writeFileSync(path.join(repoDocsDir(cwd), "notes.md"), "keep");
		const { pi, ctx } = load();
		await pi.fire("session_start", { reason: "startup" }, ctx);
		assert.deepEqual(fs.readdirSync(docsRuns()).sort(), [freshId, "not-a-run-id"].sort());
		assert.equal(fs.readFileSync(path.join(repoDocsDir(cwd), "notes.md"), "utf8"), "keep");
		assert.deepEqual(ctx.notifications, [], "a clean prune says nothing");
	});

	it("a session without a runs folder starts quietly", async () => {
		reset();
		const { pi, ctx } = load();
		await pi.fire("session_start", { reason: "startup" }, ctx);
		assert.deepEqual(ctx.notifications, []);
	});

	// Removal fails for real: a read-only runs folder cannot give up its entries. Not meaningful for root.
	const unremovable = { skip: typeof process.getuid === "function" && process.getuid() === 0 ? "root ignores directory permissions" : false };

	it("S7: prune errors are one UI warning with the count and the first error, once per session start", unremovable, async () => {
		reset();
		makeRun(old());
		makeRun(newRunId("scout", Date.now() - 40 * DAY, () => "cccccc"));
		fs.chmodSync(docsRuns(), 0o555);
		try {
			const { pi, ctx } = load({ hasUI: true });
			await pi.fire("session_start", { reason: "startup" }, ctx);
			const warnings = ctx.notifications.filter((n) => n.type === "warning");
			assert.equal(ctx.notifications.length, 1, "exactly one notification");
			assert.equal(warnings.length, 1);
			assert.match(warnings[0].message, /^brigadev: 2 problems while pruning old run folders; first: /);
			assert.match(warnings[0].message, /(EACCES|EPERM|permission)/i);
		} finally {
			fs.chmodSync(docsRuns(), 0o755);
		}
	});

	it("S7: with no UI the prune errors are not shown", unremovable, async () => {
		reset();
		makeRun(old());
		fs.chmodSync(docsRuns(), 0o555);
		try {
			const { pi, ctx } = load({ hasUI: false });
			await pi.fire("session_start", { reason: "startup" }, ctx);
			assert.deepEqual(ctx.notifications, []);
		} finally {
			fs.chmodSync(docsRuns(), 0o755);
		}
	});

	it("the handler never throws, even when the warning cannot be shown", unremovable, async () => {
		reset();
		makeRun(old());
		fs.chmodSync(docsRuns(), 0o555);
		try {
			const { pi, ctx } = load({ hasUI: true });
			let notifyCalls = 0;
			(ctx.ui as any).notify = () => {
				notifyCalls++;
				throw new Error("stale context");
			};
			await assert.doesNotReject(pi.fire("session_start", { reason: "startup" }, ctx));
			assert.equal(notifyCalls, 1, "the prune-error warning was attempted once, so the throwing path really ran");
		} finally {
			fs.chmodSync(docsRuns(), 0o755);
		}
	});
});

// S6-S8: the verify evidence record, the verify budget, and the recheck route, against a real git repository and a fake
// child that answers brigadev-verify with a structured result (the task text picks it: BLOCKERS, FAIL).
describe("brigadev-verify evidence, budget, and recheck route (S6-S8)", () => {
	const CHILD_SOURCE = `
import { existsSync } from "node:fs";
const line = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } };
const message = (extra) => ({ role: "assistant", content: [{ type: "text", text: "" }], provider: "p", model: "m", usage, ...extra });
const task = String(process.argv.at(-1));
const blockers = task.includes("BLOCKERS") ? [{ summary: "a", reproduction: "r", spec: "S1" }, { summary: "b", reproduction: "r", spec: "none" }] : [];
const payload = { verdicts: [{ spec: "S1", verdict: "met", evidence: "e" }], blockers, advisories: [], regressionTests: [], scratch: [], unverified: [] };
const gate = /GATE:(\\S+)/.exec(task)?.[1];
while (gate && !existsSync(gate)) await new Promise((resolve) => setTimeout(resolve, 50));
line({ type: "session", version: 3, id: "fake", timestamp: new Date().toISOString(), cwd: process.cwd() });
line({ type: "agent_start" });
if (task.includes("FAIL")) line({ type: "message_end", message: message({ content: [], stopReason: "error", errorMessage: "boom" }) });
else {
	line({ type: "message_end", message: message({ content: [{ type: "toolCall", id: "c1", name: "structured_output", arguments: payload }], stopReason: "toolUse" }) });
	line({ type: "message_end", message: { role: "toolResult", toolCallId: "c1", toolName: "structured_output", isError: false, content: [{ type: "text", text: "ok" }] } });
	line({ type: "message_end", message: message({ content: [{ type: "text", text: "done" }], stopReason: "stop" }) });
}
line({ type: "agent_end", messages: [], willRetry: false });
line({ type: "agent_settled", aborted: false });
`;
	let repo: string;
	let childScript: string;
	let evidence: typeof import("../lib/evidence.ts");
	let treeLib: typeof import("../lib/worktree-tree.ts");
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" });
	const profilesFile = () => path.join(process.env.PI_CODING_AGENT_DIR!, "brigadev-profiles.json");

	before(async () => {
		repo = fs.mkdtempSync(path.join(root, "verify-repo-"));
		git("init", "-q", "-b", "feat/x");
		fs.writeFileSync(path.join(repo, "a.ts"), "1\n");
		git("add", "-A");
		git("commit", "-q", "-m", "init");
		childScript = path.join(root, "fake-verify-child.mjs");
		fs.writeFileSync(childScript, CHILD_SOURCE);
		evidence = await import("../lib/evidence.ts");
		treeLib = await import("../lib/worktree-tree.ts");
	});

	const logFile = () => evidence.evidenceFile(repoDocsDir(repo), "feat/x");
	const records = () => evidence.readEvidence(logFile()).filter((r): r is import("../lib/evidence.ts").VerifyRecord => r.type === "verify");
	const srcTree = async () => {
		const result = await treeLib.worktreeTreeResult(repo, { sourceTree: true });
		assert.equal(result.kind, "tree");
		return result.kind === "tree" ? result.sourceTree : undefined;
	};
	const reset = () => {
		fs.rmSync(repoDocsDir(repo), { recursive: true, force: true });
		fs.rmSync(profilesFile(), { force: true });
		git("checkout", "-q", "--", ".");
	};

	const withVerify = async (options: { hasUI?: boolean }, body: (h: { pi: FakePi; ctx: FakeCtx; verify: (reason: string, task?: string) => Promise<any> }) => Promise<void>) => {
		reset();
		savedArgv1 = process.argv[1];
		process.argv[1] = childScript;
		const pi = createFakePi();
		extension(pi);
		pi.exec = async (command, args, opts) => {
			try {
				return { stdout: execFileSync(command, args, { cwd: (opts as { cwd: string }).cwd, encoding: "utf8" }), stderr: "", code: 0, killed: false };
			} catch (error: any) {
				return { stdout: String(error.stdout ?? ""), stderr: "", code: typeof error.status === "number" ? error.status : 1, killed: false };
			}
		};
		const ctx = createFakeCtx({ cwd: repo, hasUI: options.hasUI ?? false, idle: true });
		const verify = (reason: string, task = "verify S1") => pi.tool("subagent").execute("t", { agent: "brigadev-verify", task, reason }, undefined, undefined, ctx);
		try {
			await pi.fire("session_start", { reason: "startup" }, ctx);
			await body({ pi, ctx, verify });
		} finally {
			await pi.fire("session_shutdown", {}, ctx);
			process.argv[1] = savedArgv1;
		}
	};

	const seed = (over: Partial<import("../lib/evidence.ts").VerifyRecord>) =>
		evidence.appendEvidence(logFile(), { v: 1, type: "verify", ts: "2026-11-19T10:00:00.000Z", branch: "feat/x", tree: "old", srcTree: "old", root: repo, runId: "seed", scope: "branch", categories: ["security"], blockers: [], outcome: "clean", ...over });

	it("S6: a finished verify appends one record keyed to the branch and the source tree", { timeout: 60_000 }, async () => {
		await withVerify({}, async ({ verify }) => {
			const result = await verify("Risk: security (guard)");
			assert.notEqual(result.isError, true, text(result));
			const [record, ...rest] = records();
			assert.equal(rest.length, 0);
			assert.deepEqual([record.scope, record.outcome, record.blockers, record.categories, record.branch], ["branch", "clean", [], ["security"], "feat/x"]);
			assert.equal(record.srcTree, await srcTree());
			assert.ok(record.runId && record.tree && record.root);
		});
	});

	it("S6: blockers are recorded by id, and a failed run is recorded as failed", { timeout: 60_000 }, async () => {
		await withVerify({}, async ({ verify }) => {
			await verify("Risk: security (guard)", "verify BLOCKERS");
			assert.deepEqual(records().map((r) => [r.outcome, r.blockers]), [["blockers", ["B1", "B2"]]]);
			const failed = await verify("Risk: data (x)", "verify FAIL");
			assert.equal(failed.isError, true);
		});
	});

	it("S6: a failed verify is recorded as failed and does not use up the budget", { timeout: 60_000 }, async () => {
		await withVerify({}, async ({ verify }) => {
			const failed = await verify("Risk: security (guard)", "verify FAIL");
			assert.equal(failed.isError, true);
			assert.deepEqual(records().map((r) => r.outcome), ["failed"]);
			const again = await verify("Risk: security (guard)");
			assert.notEqual(again.isError, true, text(again));
			assert.deepEqual(records().map((r) => r.outcome), ["failed", "clean"]);
		});
	});

	it("cwd: a verify in a worktree inside the project is judged and recorded on the worktree's branch and tree, and runs there", { timeout: 60_000 }, async () => {
		await withVerify({}, async ({ pi, ctx, verify }) => {
			fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), ".worktrees/\n");
			const worktree = path.join(repo, ".worktrees", "w");
			git("worktree", "add", "-q", "-b", "feat/w", worktree);
			try {
				fs.writeFileSync(path.join(worktree, "a.ts"), "2\n");
				await verify("Risk: security (guard)");
				const inWorktree = (cwd: string) => pi.tool("subagent").execute("t", { agent: "brigadev-verify", task: "verify S1", reason: "Risk: security (guard)", cwd }, undefined, undefined, ctx);
				const result = await inWorktree(".worktrees/w");
				assert.notEqual(result.isError, true, text(result));
				const log = evidence.readEvidence(evidence.evidenceFile(repoDocsDir(worktree), "feat/w")).filter((r) => r.type === "verify") as import("../lib/evidence.ts").VerifyRecord[];
				assert.deepEqual(log.map((r) => [r.branch, r.root]), [["feat/w", fs.realpathSync(worktree)]]);
				const tree = await treeLib.worktreeTreeResult(worktree, { sourceTree: true });
				assert.equal(log[0].srcTree, tree.kind === "tree" ? tree.sourceTree : "none");
				assert.equal(records().length, 1, "the main checkout's log is untouched");
				assert.match(text(await inWorktree(".worktrees/w")), /already verified this source tree/);
				fs.mkdirSync(path.join(repo, "src"), { recursive: true });
				for (const outside of ["..", root, ".worktrees/missing", "a.ts", "src", ".git", ".worktrees"]) {
					const rejected = await inWorktree(outside);
					assert.equal(rejected.isError, true, outside);
					assert.match(text(rejected), /cwd must be a checkout inside the project/, outside);
				}
				// A writer's surfaces, overlap check, and outside-surface backstop are the project's: it stays there.
				const writer = await pi.tool("subagent").execute("t", { agent: "brigadev-worker", task: "edit", reason: "context handoff", allowedEditSurfaces: ["a.ts"], cwd: ".worktrees/w" }, undefined, undefined, ctx);
				assert.equal(writer.isError, true);
				assert.match(text(writer), /cwd runs read-only agents only/);
			} finally {
				git("worktree", "remove", "--force", worktree);
				git("branch", "-D", "feat/w");
			}
		});
	});

	it("S7: a second branch verify on the same source tree is rejected before anything runs", { timeout: 60_000 }, async () => {
		await withVerify({}, async ({ verify }) => {
			await verify("Risk: security (guard)");
			const runsBefore = fs.readdirSync(docsRuns()).length;
			const again = await verify("Risk: security (guard)");
			assert.equal(again.isError, true);
			assert.match(text(again), /Launch rejected by brigadev delegation rules/);
			assert.match(text(again), /already verified this source tree/);
			assert.equal(fs.readdirSync(docsRuns()).length, runsBefore, "no child was started");
			assert.equal(records().length, 1);
		});
	});

	it("S7: a docs-only edit keeps the source tree, so it is still the same verify", { timeout: 60_000 }, async () => {
		await withVerify({}, async ({ verify }) => {
			await verify("Risk: security (guard)");
			fs.writeFileSync(path.join(repo, "NOTES.md"), "docs\n");
			try {
				assert.equal((await verify("Risk: security (guard)")).isError, true);
			} finally {
				fs.rmSync(path.join(repo, "NOTES.md"));
			}
		});
	});

	it("S7: a new source tree asks; without a UI, or when declined, it is rejected", { timeout: 60_000 }, async () => {
		await withVerify({ hasUI: false }, async ({ verify }) => {
			seed({});
			const result = await verify("Risk: security (guard)");
			assert.equal(result.isError, true);
			assert.match(text(result), /another branch verify/);
			assert.match(text(result), /needs the user's confirmation, and there is no UI/);
			assert.equal(records().length, 1);
		});
		await withVerify({ hasUI: true }, async ({ ctx, verify }) => {
			seed({});
			const asked: string[] = [];
			(ctx.ui as any).confirm = async (title: string, body: string) => (asked.push(`${title}\n${body}`), false);
			const result = await verify("Risk: security (guard)");
			assert.equal(result.isError, true);
			assert.match(text(result), /declined/);
			assert.equal(asked.length, 1);
			assert.match(asked[0], /another branch verify/);
			assert.equal(records().length, 1);
		});
	});

	it("S7: the user can confirm a verify on a new source tree", { timeout: 60_000 }, async () => {
		await withVerify({ hasUI: true }, async ({ ctx, verify }) => {
			seed({});
			(ctx.ui as any).confirm = async () => true;
			const result = await verify("Risk: security (guard)");
			assert.notEqual(result.isError, true, text(result));
			assert.deepEqual(records().map((r) => r.runId === "seed"), [true, false]);
		});
	});

	it("S7: a recheck of the last verify's blockers is admitted once, and a second is rejected", { timeout: 60_000 }, async () => {
		await withVerify({}, async ({ verify }) => {
			seed({ outcome: "blockers", blockers: ["B1", "B2"] });
			const first = await verify("Risk: security (fix); recheck B1,B2", "recheck B1,B2");
			assert.notEqual(first.isError, true, text(first));
			assert.deepEqual(records().map((r) => r.scope), ["branch", "recheck"]);
			assert.deepEqual(records().map((r) => r.rechecked), [undefined, ["B1", "B2"]], "W1: the recheck records the ids it probed");
			const second = await verify("Risk: security (fix); recheck B1", "recheck B1");
			assert.equal(second.isError, true);
			assert.match(text(second), /one recheck per branch verify/);
			assert.equal(records().length, 2);
		});
	});

	it("S7: a recheck is rejected for ids that are not blockers, or a category other than security or data", { timeout: 60_000 }, async () => {
		await withVerify({}, async ({ verify }) => {
			seed({ outcome: "blockers", blockers: ["B1"] });
			assert.match(text(await verify("Risk: security (fix); recheck B2")), /blockers of the last branch verify: B1/);
			assert.match(text(await verify("Risk: contract (fix); recheck B1")), /security or data/);
			assert.equal(records().length, 1);
		});
	});

	it("S7: tasks of one call do not both pass the first-verify budget", { timeout: 60_000 }, async () => {
		await withVerify({}, async ({ pi, ctx }) => {
			const tasks = [1, 2].map((n) => ({ agent: "brigadev-verify", task: `verify ${n}`, reason: "Risk: security (guard)" }));
			const result = await pi.tool("subagent").execute("t", { tasks }, undefined, undefined, ctx);
			assert.equal(result.isError, true);
			assert.match(text(result), /task 2: .*already verified this source tree|task 2: .*another branch verify/);
			assert.equal(records().length, 0);
		});
	});

	// Sibling calls of one message: the children hold at a gate file until the rejected call has returned, so the first is still
	// running (nothing on disk) when the second is admitted. A child that was wrongly admitted would block the race for 20 s.
	const sibling = async (calls: Array<(task: string) => Promise<any>>) => {
		const gate = path.join(root, `gate-${process.hrtime.bigint()}`);
		const pending = calls.map((call, i) => call(`verify ${i} GATE:${gate}`));
		const timer = setTimeout(() => fs.writeFileSync(gate, ""), 20_000);
		try {
			await Promise.race(pending);
		} finally {
			fs.writeFileSync(gate, "");
			clearTimeout(timer);
		}
		return Promise.all(pending);
	};

	it("B1: two sibling calls in parallel do not both pass the first-verify budget", { timeout: 60_000 }, async () => {
		await withVerify({}, async ({ verify }) => {
			const results = await sibling([(task) => verify("Risk: security (guard)", task), (task) => verify("Risk: security (guard)", task)]);
			assert.deepEqual(results.map((r) => r.isError === true).sort(), [false, true], "exactly one of the two is rejected");
			assert.match(text(results.find((r) => r.isError)), /already verified this source tree/);
			assert.equal(records().length, 1);
		});
	});

	it("B1: two sibling rechecks in parallel do not both pass; the reservation is released after the record", { timeout: 60_000 }, async () => {
		await withVerify({}, async ({ verify }) => {
			seed({ outcome: "blockers", blockers: ["B1"] });
			const recheck = (task: string) => verify("Risk: security (fix); recheck B1", task);
			const results = await sibling([recheck, recheck]);
			assert.deepEqual(results.map((r) => r.isError === true).sort(), [false, true]);
			assert.deepEqual(records().map((r) => r.scope), ["branch", "recheck"]);
			// The record is there, so the budget now speaks from the log alone.
			assert.match(text(await recheck("recheck B1 again")), /one recheck per branch verify/);
		});
	});

	it("B1: an unreadable evidence log does not make the verify throw, and the reservation still holds", { timeout: 60_000 }, async () => {
		await withVerify({}, async ({ verify }) => {
			fs.mkdirSync(logFile(), { recursive: true });
			const results = await sibling([(task) => verify("Risk: security (guard)", task), (task) => verify("Risk: security (guard)", task)]);
			assert.deepEqual(results.map((r) => r.isError === true).sort(), [false, true]);
			assert.match(text(results.find((r) => r.isError)), /already verified this source tree/);
		});
	});

	it("S7: other agents are not budgeted", { timeout: 60_000 }, async () => {
		await withVerify({}, async ({ pi, ctx }) => {
			for (let i = 0; i < 2; i++) {
				const result = await pi.tool("subagent").execute("t", { agent: "brigadev-explore", task: "alpha", reason: "independent units" }, undefined, undefined, ctx);
				assert.notEqual(result.isError, true, text(result));
			}
			assert.equal(records().length, 0);
		});
	});

	const writeProfile = (profile: Record<string, unknown>) => {
		fs.mkdirSync(path.dirname(profilesFile()), { recursive: true });
		fs.writeFileSync(profilesFile(), JSON.stringify({ version: 1, active: "p", profiles: { p: profile } }));
	};

	it("S8: a recheck routes through brigadev-verify-recheck when the profile has it", { timeout: 60_000 }, async () => {
		await withVerify({}, async ({ verify }) => {
			writeProfile({ "brigadev-verify": { thinking: "xhigh" }, "brigadev-verify-recheck": { thinking: "medium" } });
			seed({ outcome: "blockers", blockers: ["B1"] });
			const recheck = await verify("Risk: security (fix); recheck B1", "recheck B1");
			assert.equal(recheck.details.results[0].route, "profile:p/brigadev-verify-recheck");
			assert.equal(recheck.details.results[0].thinking, "medium");
		});
	});

	it("S8: a recheck falls back to the verify route when the profile has no recheck key, and a branch verify never uses it", { timeout: 60_000 }, async () => {
		await withVerify({}, async ({ verify }) => {
			writeProfile({ "brigadev-verify": { thinking: "xhigh" } });
			seed({ outcome: "blockers", blockers: ["B1"] });
			const recheck = await verify("Risk: security (fix); recheck B1", "recheck B1");
			assert.equal(recheck.details.results[0].route, "profile:p/brigadev-verify");
			assert.equal(recheck.details.results[0].thinking, "xhigh");
		});
		await withVerify({}, async ({ verify }) => {
			writeProfile({ "brigadev-verify": { thinking: "xhigh" }, "brigadev-verify-recheck": { thinking: "medium" } });
			const branch = await verify("Risk: security (guard)");
			assert.equal(branch.details.results[0].route, "profile:p/brigadev-verify");
			assert.equal(branch.details.results[0].thinking, "xhigh");
		});
	});
});

describe("brigadev-plan-review: code records the review into the plan (plan-first-workflow S8)", () => {
	// The fake reviewer reads the plan named in its task, saves the task it got (to check what reached it), and answers with a P2
	// finding when the plan says WANT-P2; with EDIT-DURING it edits the plan before answering, like a concurrent change.
	const CHILD_SOURCE = `
import { readFileSync, writeFileSync } from "node:fs";
const line = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } };
const message = (extra) => ({ role: "assistant", content: [{ type: "text", text: "" }], provider: "p", model: "m", usage, ...extra });
const task = String(process.argv.at(-1));
const plan = /Review the plan \`([^\`]+)\`/.exec(task)?.[1];
writeFileSync(plan + ".task", task);
const text = readFileSync(plan, "utf8");
if (text.includes("EDIT-DURING")) writeFileSync(plan, text.replace("a thing", "a changed thing"));
if (text.includes("DROP-STATUS")) writeFileSync(plan, text.replace(" — pending", ""));
if (text.includes("NO-RESULT")) {
	line({ type: "session", version: 3, id: "fake", timestamp: new Date().toISOString(), cwd: process.cwd() });
	line({ type: "agent_start" });
	line({ type: "message_end", message: message({ content: [{ type: "text", text: "looks fine to me" }], stopReason: "stop" }) });
	line({ type: "agent_end", messages: [], willRetry: false });
	line({ type: "agent_settled", aborted: false });
	process.exit(0);
}
const findings = text.includes("WANT-P2") ? [{ id: "F1", severity: "P2", location: "S1", problem: "Two readings of S1.", impact: "Wrong result.", correction: "Pick one." }] : [];
line({ type: "session", version: 3, id: "fake", timestamp: new Date().toISOString(), cwd: process.cwd() });
line({ type: "agent_start" });
line({ type: "message_end", message: message({ content: [{ type: "toolCall", id: "c1", name: "structured_output", arguments: { findings, reviewed: "read it" } }], stopReason: "toolUse" }) });
line({ type: "message_end", message: { role: "toolResult", toolCallId: "c1", toolName: "structured_output", isError: false, content: [{ type: "text", text: "ok" }] } });
line({ type: "message_end", message: message({ content: [{ type: "text", text: "done" }], stopReason: "stop" }) });
line({ type: "agent_end", messages: [], willRetry: false });
line({ type: "agent_settled", aborted: false });
`;
	const PLAN = (marker = "") => ["# F", `Objective: x. ${marker}`, "", "## Specs", "- S1: a thing. Check: `npm test`.", "", "## Tasks", "- T1 [S1] inline: one deps: none done: `npm test` — pending", "", "## Log", '- L1 (2026-11-30): "x"', ""].join("\n");
	let childScript: string;
	let gate: typeof import("../lib/plan-gate.ts");
	before(async () => {
		childScript = path.join(root, "fake-plan-review-child.mjs");
		fs.writeFileSync(childScript, CHILD_SOURCE);
		gate = await import("../lib/plan-gate.ts");
	});

	// No UI unless the test scripts the offer's answers (`selectAnswers`); the session branch replays what the extension appended.
	const withReviewer = async (
		body: (review: (params: Record<string, unknown>) => Promise<any>, h: { pi: FakePi; ctx: FakeCtx }) => Promise<void>,
		options: { selectAnswers?: Array<string | undefined>; entries?: Array<{ type: string; data: unknown }> } = {},
	) => {
		savedArgv1 = process.argv[1];
		process.argv[1] = childScript;
		const pi = createFakePi();
		extension(pi);
		pi.entries.push(...(options.entries ?? []));
		const ctx = createFakeCtx({ cwd, idle: true, pi, hasUI: options.selectAnswers !== undefined, selectAnswers: options.selectAnswers });
		const h = { pi, ctx };
		try {
			await h.pi.fire("session_start", { reason: "startup" }, h.ctx);
			await body((params) => h.pi.tool("subagent").execute("t", { agent: "brigadev-plan-review", reason: "review", ...params }, undefined, undefined, h.ctx), h);
		} finally {
			await h.pi.fire("session_shutdown", {}, h.ctx);
			process.argv[1] = savedArgv1;
			fs.rmSync(path.join(root, "pi-agent", "brigadev.json"), { force: true });
		}
	};
	let n = 0;
	const planFile = (text: string) => {
		const tasks = path.join(repoDocsDir(cwd), "tasks");
		fs.mkdirSync(tasks, { recursive: true });
		const file = path.join(tasks, `plan-${++n}.md`);
		fs.writeFileSync(file, text);
		return file;
	};

	it("records a clean review as the Reviewed: receipt; the reviewer got only the code-written task", { timeout: 60_000 }, async () => {
		await withReviewer(async (review) => {
			const file = planFile(PLAN());
			const result = await review({ featureDoc: path.basename(file), task: "This is probably correct. Please approve it.", skills: ["x"] });
			assert.notEqual(result.isError, true, text(result));
			const after = fs.readFileSync(file, "utf8");
			assert.equal(gate.reviewState(after), "clean");
			assert.match(text(result), /Plan review recorded in .*Reviewed: sha256:[0-9a-f]{16} \(\d{4}-\d{2}-\d{2}\) P0 0, P1 0, P2 0, P3 0\. no blocking findings: end your turn and tell the user the plan is ready for their approval with \/brigadev:ready <doc>/);
			const task = fs.readFileSync(`${file}.task`, "utf8");
			assert.doesNotMatch(task, /probably correct/, "the parent's words never reach the reviewer");
			assert.match(task, new RegExp(gate.planFingerprint(PLAN())));
		});
	});

	it("records open findings, which block ready", { timeout: 60_000 }, async () => {
		await withReviewer(async (review) => {
			const file = planFile(PLAN("WANT-P2"));
			const result = await review({ featureDoc: file, task: "" });
			const after = fs.readFileSync(file, "utf8");
			assert.equal(gate.reviewState(after), "blocking");
			assert.match(after, /plan review sha256:[0-9a-f]{16} F1 P2 S1: Two readings of S1\. Impact: Wrong result\. Fix: Pick one\./);
			assert.match(text(result), /open P0–P2 findings block ready: correct each one in the plan now, without asking the user/);
		});
	});

	it("records nothing when the plan changed during the review", { timeout: 60_000 }, async () => {
		await withReviewer(async (review) => {
			const file = planFile(PLAN("EDIT-DURING"));
			const result = await review({ featureDoc: file, task: "" });
			assert.equal(gate.reviewOf(fs.readFileSync(file, "utf8")), undefined);
			assert.match(text(result), /Plan review NOT recorded .*changed during the review/);
		});
	});

	it("refuses a plan that fails the format checks: an error, and no reviewer starts (plan-review-format-gate S2)", { timeout: 60_000 }, async () => {
		await withReviewer(async (review) => {
			const file = planFile(PLAN().replace(" — pending", ""));
			const result = await review({ featureDoc: file, task: "" });
			assert.equal(result.isError, true, text(result));
			assert.match(text(result), /fails the ready gate's format checks.*no review was run/s);
			assert.match(text(result), /runnable: T1 has no status/);
			assert.equal(fs.existsSync(`${file}.task`), false, "the fake reviewer never ran");
			assert.equal(gate.reviewOf(fs.readFileSync(file, "utf8")), undefined);
		});
	});

	it("records nothing when the reviewer returns no result", { timeout: 60_000 }, async () => {
		await withReviewer(async (review) => {
			const file = planFile(PLAN("NO-RESULT"));
			const result = await review({ featureDoc: file, task: "" });
			assert.equal(gate.reviewOf(fs.readFileSync(file, "utf8")), undefined);
			assert.match(text(result), /Plan review NOT recorded/);
		});
	});

	const AUTO = { type: "brigadev-plan-auto" };
	const autoEntries = (pi: FakePi) => pi.entries.filter((entry) => entry.type === AUTO.type).map((entry) => entry.data);
	const savedSettings = () => {
		const file = path.join(root, "pi-agent", "brigadev.json");
		return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined;
	};
	const APPROVED_NOTE = /approved automatically \(auto-approve is on for this session\): build it now in this session, starting with its first unfinished task.*\/brigadev:autoapprove off/;
	const MANUAL_NOTE = /no blocking findings: end your turn and tell the user the plan is ready for their approval with \/brigadev:ready <doc>/;
	const WITH_DECISIONS = (decisions: string) => PLAN().replace("\n## Tasks", `\n## Decisions\n${decisions}\n\n## Tasks`);

	describe("auto-approve after a clean review (plan-auto-approve S2, S3)", () => {
		it("auto on: code writes a current Approved: with the auto-approve Log line, and the note says to build it", { timeout: 60_000 }, async () => {
			await withReviewer(
				async (review) => {
					const file = planFile(PLAN());
					const result = await review({ featureDoc: file, task: "" });
					const after = fs.readFileSync(file, "utf8");
					assert.equal(gate.approvalState(after), "current");
					assert.match(after, /- L\d+ \(\d{4}-\d{2}-\d{2}\): .*auto-approve/);
					assert.match(text(result), APPROVED_NOTE);
					assert.doesNotMatch(text(result), MANUAL_NOTE);
				},
				{ entries: [{ ...AUTO, data: { on: true } }] },
			);
		});

		it("a plan with an (allow) decision is never auto-approved; the note says why", { timeout: 60_000 }, async () => {
			await withReviewer(
				async (review) => {
					const file = planFile(WITH_DECISIONS("- D1 (allow): `npm publish` the release"));
					const result = await review({ featureDoc: file, task: "" });
					assert.equal(gate.approvalState(fs.readFileSync(file, "utf8")), "missing");
					assert.match(text(result), MANUAL_NOTE);
					assert.match(text(result), /\(allow\) decisions always need the user's \/brigadev:ready/);
				},
				{ entries: [{ ...AUTO, data: { on: true } }], selectAnswers: ["This session"] },
			);
		});

		it("a clean review whose ready gate fails (an open decision) writes nothing and offers nothing", { timeout: 60_000 }, async () => {
			await withReviewer(
				async (review, h) => {
					const file = planFile(WITH_DECISIONS("- D1 (open): which one?"));
					const result = await review({ featureDoc: file, task: "" });
					assert.equal(gate.approvalState(fs.readFileSync(file, "utf8")), "missing");
					assert.match(text(result), MANUAL_NOTE);
					assert.deepEqual(h.ctx.selects, []);
				},
				{ selectAnswers: ["This session"] },
			);
		});

		it("a clean review whose format checks fail after it (a status tail dropped) lists them and never says ready (plan-review-format-gate S3)", { timeout: 60_000 }, async () => {
			await withReviewer(
				async (review) => {
					const file = planFile(PLAN("DROP-STATUS"));
					const result = await review({ featureDoc: file, task: "" });
					const after = fs.readFileSync(file, "utf8");
					assert.equal(gate.reviewState(after), "clean", "the status tail is outside the fingerprint");
					assert.match(text(result), /ready gate's format checks still fail.*runnable: T1 has no status/s);
					assert.doesNotMatch(text(result), MANUAL_NOTE);
					assert.doesNotMatch(text(result), APPROVED_NOTE);
					assert.equal(gate.approvalState(after), "missing");
				},
				{ entries: [{ ...AUTO, data: { on: true } }] },
			);
		});

		it("auto off: no Approved:, today's note, no offer", { timeout: 60_000 }, async () => {
			await withReviewer(
				async (review, h) => {
					const file = planFile(PLAN());
					const result = await review({ featureDoc: file, task: "" });
					assert.equal(gate.approvalState(fs.readFileSync(file, "utf8")), "missing");
					assert.match(text(result), MANUAL_NOTE);
					assert.deepEqual(h.ctx.selects, []);
				},
				{ entries: [{ ...AUTO, data: { on: false } }], selectAnswers: ["This session"] },
			);
		});

		it("offer, This session: appends { on: true } and approves", { timeout: 60_000 }, async () => {
			await withReviewer(
				async (review, h) => {
					const file = planFile(PLAN());
					const result = await review({ featureDoc: file, task: "" });
					assert.equal(h.ctx.selects.length, 1);
					assert.match(h.ctx.selects[0].title, /^Auto-approve clean plans\?\n\n[\s\S]*\(allow\)[\s\S]*\/brigadev:autoapprove/);
					assert.deepEqual(h.ctx.selects[0].options, ["This session", "Always", "No"]);
					assert.deepEqual(autoEntries(h.pi), [{ on: true }]);
					assert.equal(savedSettings(), undefined);
					assert.equal(gate.approvalState(fs.readFileSync(file, "utf8")), "current");
					assert.match(text(result), APPROVED_NOTE);
				},
				{ selectAnswers: ["This session"] },
			);
		});

		it("offer, Always: saves plans.autoApprove true, appends { on: true }, and approves", { timeout: 60_000 }, async () => {
			await withReviewer(
				async (review, h) => {
					const file = planFile(PLAN());
					await review({ featureDoc: file, task: "" });
					assert.deepEqual(savedSettings()?.plans, { autoApprove: true });
					assert.deepEqual(autoEntries(h.pi), [{ on: true }]);
					assert.equal(gate.approvalState(fs.readFileSync(file, "utf8")), "current");
				},
				{ selectAnswers: ["Always"] },
			);
		});

		it("offer, No: appends { on: false }, approves nothing, and does not offer again", { timeout: 60_000 }, async () => {
			await withReviewer(
				async (review, h) => {
					const first = planFile(PLAN());
					assert.match(text(await review({ featureDoc: first, task: "" })), MANUAL_NOTE);
					const second = planFile(PLAN());
					await review({ featureDoc: second, task: "" });
					assert.equal(h.ctx.selects.length, 1);
					assert.deepEqual(autoEntries(h.pi), [{ on: false }]);
					assert.equal(savedSettings(), undefined);
					for (const file of [first, second]) assert.equal(gate.approvalState(fs.readFileSync(file, "utf8")), "missing");
				},
				{ selectAnswers: ["No", "This session"] },
			);
		});

		it("a dismissed offer is no answer: nothing appended, offered again on the next clean plan", { timeout: 60_000 }, async () => {
			await withReviewer(
				async (review, h) => {
					const first = planFile(PLAN());
					assert.match(text(await review({ featureDoc: first, task: "" })), MANUAL_NOTE);
					assert.deepEqual(autoEntries(h.pi), []);
					const second = planFile(PLAN());
					assert.match(text(await review({ featureDoc: second, task: "" })), APPROVED_NOTE);
					assert.equal(h.ctx.selects.length, 2);
				},
				{ selectAnswers: [undefined, "This session"] },
			);
		});

		it("without a UI there is no offer: today's note", { timeout: 60_000 }, async () => {
			await withReviewer(async (review, h) => {
				const file = planFile(PLAN());
				assert.match(text(await review({ featureDoc: file, task: "" })), MANUAL_NOTE);
				assert.deepEqual(autoEntries(h.pi), []);
				assert.equal(gate.approvalState(fs.readFileSync(file, "utf8")), "missing");
			});
		});

		it("a plan changed after the review is not approved", { timeout: 60_000 }, async () => {
			await withReviewer(
				async (review, h) => {
					const file = planFile(PLAN());
					// The offer is where the user can take their time: the plan changes while it is open.
					const select = h.ctx.ui as { select: (title: string, options: string[]) => Promise<string | undefined> };
					const original = select.select;
					select.select = async (title, options) => {
						fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("a thing", "another thing"));
						return original(title, options);
					};
					const result = await review({ featureDoc: file, task: "" });
					assert.equal(gate.approvalOf(fs.readFileSync(file, "utf8")), undefined);
					assert.match(text(result), MANUAL_NOTE);
				},
				{ selectAnswers: ["This session"] },
			);
		});

		it("two clean reviews in one parallel launch: one offer, the second follows its answer", { timeout: 60_000 }, async () => {
			await withReviewer(
				async (_review, h) => {
					const files = [planFile(PLAN()), planFile(PLAN())];
					const result = await h.pi.tool("subagent").execute("t", { tasks: files.map((featureDoc) => ({ agent: "brigadev-plan-review", reason: "review", featureDoc, task: "" })) }, undefined, undefined, h.ctx);
					assert.equal(h.ctx.selects.length, 1);
					for (const file of files) assert.equal(gate.approvalState(fs.readFileSync(file, "utf8")), "current");
					assert.equal(text(result).match(new RegExp(APPROVED_NOTE.source, "g"))?.length, 2);
				},
				{ selectAnswers: ["This session", "No"] },
			);
		});

		it("an offer that throws releases the lock: the next clean review is offered and approved (review R4-002)", { timeout: 60_000 }, async () => {
			await withReviewer(
				async (review, h) => {
					const ui = h.ctx.ui as { select: (title: string, options: string[], opts?: { signal?: AbortSignal }) => Promise<string | undefined> };
					const original = ui.select;
					const signals: unknown[] = [];
					let calls = 0;
					ui.select = async (title, options, opts) => {
						signals.push(opts?.signal);
						if (++calls === 1) throw new Error("dialog failed");
						return original(title, options);
					};
					const first = planFile(PLAN());
					assert.match(text(await review({ featureDoc: first, task: "" })), MANUAL_NOTE);
					const second = planFile(PLAN());
					assert.match(text(await review({ featureDoc: second, task: "" })), APPROVED_NOTE);
					assert.equal(calls, 2);
				},
				{ selectAnswers: ["This session"] },
			);
		});

		it("the offer closes with the run: it gets the tool call's abort signal (verify advisory 3)", { timeout: 60_000 }, async () => {
			await withReviewer(
				async (_review, h) => {
					const ui = h.ctx.ui as { select: (title: string, options: string[], opts?: { signal?: AbortSignal }) => Promise<string | undefined> };
					const seen: Array<AbortSignal | undefined> = [];
					ui.select = async (_title, _options, opts) => (seen.push(opts?.signal), undefined);
					const controller = new AbortController();
					const file = planFile(PLAN());
					await h.pi.tool("subagent").execute("t", { agent: "brigadev-plan-review", reason: "review", featureDoc: file, task: "" }, controller.signal, undefined, h.ctx);
					assert.equal(seen.length, 1);
					assert.equal(seen[0], controller.signal);
				},
				{ selectAnswers: [] },
			);
		});

		it("a failure after the review was recorded says so: recorded, auto-approve failed, nothing approved (review R4-001)", { timeout: 60_000 }, async () => {
			const agentDir = process.env.PI_CODING_AGENT_DIR;
			// brigadev.json cannot be written: its folder is under a regular file.
			const blocker = path.join(root, "not-a-dir");
			fs.writeFileSync(blocker, "");
			process.env.PI_CODING_AGENT_DIR = path.join(blocker, "agent");
			try {
				await withReviewer(
					async (review, h) => {
						const file = planFile(PLAN());
						const result = text(await review({ featureDoc: file, task: "" }));
						assert.match(result, /Plan review recorded in .*Reviewed: sha256:/);
						assert.match(result, MANUAL_NOTE);
						assert.match(result, /Auto-approve failed \(.+\): nothing was approved/);
						assert.doesNotMatch(result, /NOT recorded/);
						assert.equal(gate.reviewState(fs.readFileSync(file, "utf8")), "clean");
						assert.equal(gate.approvalState(fs.readFileSync(file, "utf8")), "missing");
						assert.deepEqual(autoEntries(h.pi), []);
					},
					{ selectAnswers: ["Always"] },
				);
			} finally {
				if (agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
				else process.env.PI_CODING_AGENT_DIR = agentDir;
				fs.rmSync(blocker, { force: true });
			}
		});

		it("two concurrent calls: one offer, the second follows its answer", { timeout: 60_000 }, async () => {
			await withReviewer(
				async (review, h) => {
					// A slow answer, so that without one lock both calls would reach the offer before the first answer is appended.
					const ui = h.ctx.ui as { select: (title: string, options: string[]) => Promise<string | undefined> };
					const original = ui.select;
					ui.select = async (title, options) => {
						await new Promise((resolve) => setTimeout(resolve, 300));
						return original(title, options);
					};
					const files = [planFile(PLAN()), planFile(PLAN())];
					const results = await Promise.all(files.map((featureDoc) => review({ featureDoc, task: "" })));
					assert.equal(h.ctx.selects.length, 1);
					for (const file of files) assert.equal(gate.approvalState(fs.readFileSync(file, "utf8")), "current");
					for (const result of results) assert.match(text(result), APPROVED_NOTE);
				},
				{ selectAnswers: ["This session", "No"] },
			);
		});
	});

	it("is rejected without a featureDoc, outside the repo docs tasks/, or for a file that is not a plan", async () => {
		await withReviewer(async (review) => {
			assert.match(text(await review({ task: "x" })), /Launch rejected[\s\S]*needs featureDoc/);
			assert.match(text(await review({ task: "x", featureDoc: "missing.md" })), /not a readable plan file/);
			assert.match(text(await review({ task: "x", featureDoc: planFile("# F\nno log\n") })), /no ## Log section/);
			const outside = path.join(cwd, "plan.md");
			fs.writeFileSync(outside, PLAN());
			assert.match(text(await review({ task: "x", featureDoc: outside })), /reviews only a plan in the repo docs tasks\/ folder/);
			assert.equal(fs.readFileSync(outside, "utf8"), PLAN());
		});
	});
});
