// A4 (S5): the worker's `beforeTool` guard, decided over the brigadev lib/ rules. The table reuses representative inputs of the
// root suite; each group names the test it copies from:
//   tests/guard-rules.test.ts  "evidence log protection" (blocks write and edit tool calls into the evidence folder and its children;
//                               blocks a bash command that writes to the evidence path; lets bash read the evidence),
//                              "file access decision" (blocks a subagent writing outside the project; blocks a sensitive path for a subagent),
//                              "bash decision" (asks on a protected branch; keeps the subagent and yolo rules: `git push` asks)
//   tests/command-classifier.test.ts  `rm -rf build` is destructive; `rm -rf /` is a hard deny.
// The evidence/docs dir is BRIGADEV_HOME in a temp dir (isolateEnv), so the real ~/.brigadev is never written.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { obj, str } from "@earendil-works/pi-schema";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import type { NestedToolExecutionResult } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { evidenceFile } from "../../lib/evidence.ts";
import { repoDocsDir } from "../../lib/repo-docs.ts";
import { createGuard, guardExtension, type GuardCall } from "../src/guard.ts";
import { readOnlyToolsFor } from "../src/verify.ts";
import { FEATURE_BRANCH, git, isolateEnv, makeWorkspace, type Isolation, type Workspace } from "./fixture.ts";

let env: Isolation;
let ws: Workspace;
before(() => {
	env = isolateEnv();
});
after(() => env.restore());
/** A fresh repo, empty evidence, and default settings for every test of the suite it is called in. */
function fresh() {
	beforeEach(() => {
		env.settings({});
		rmSync(env.brigadevHome, { recursive: true, force: true }); // no evidence carried over from an earlier test
		ws = makeWorkspace();
	});
	afterEach(() => ws.cleanup());
}

const evidenceDir = () => join(repoDocsDir(ws.repo), "evidence");
const guard = (options: { settings?: object } = {}) => createGuard({ cwd: ws.repo, settings: options.settings ? () => options.settings as never : undefined });

type Case = { name: string; call: () => GuardCall; expect: "allow" | RegExp; mode?: "yolo" };
const bash = (command: string): GuardCall => ({ name: "bash", arguments: { command } });

const NEEDS_YOU = /^needs you: /;
/** The denial of a command tells the worker how to get it approved (T5): ask with `command` set and an Approve option. */
const ASK_HINT = /ask_user_choice.*`command`.*Approve/s;
const DELIVERY = /the runner owns PR delivery/;
/** `command` five double-quoted substitutions deep: `echo "$(echo "$(…)")"`. */
const nest = (command: string): string => Array.from({ length: 5 }).reduce<string>((inner) => `echo "$(${inner})"`, command);
const COMMIT_ALONE = /a commit runs in its own bash call/;
const tasksDir = () => join(repoDocsDir(ws.repo), "tasks");
const PLAN_DOCS = /feature documents are changed with edit or write/;
const PLAN_RECEIPT = /a plan's receipts are written only by code/;
/** A plan receipt, spelled in pieces so this file holds none. */
const RECEIPT = ["Appr", "oved: sha256:0123456789abcdef (2026-11-30)"].join("");
const PLAN = (receipt?: string) => ["# F", "Objective: x.", ...(receipt ? [receipt] : []), "", "## Specs", "- S1: a. Check: `t`.", "", "## Log", ""].join("\n");

const CASES: Case[] = [
	// file tools: "blocks a subagent writing outside the project", evidence-folder writes, "blocks a sensitive path for a subagent"
	{ name: "write outside the worktree (absolute)", call: () => ({ name: "write", arguments: { path: join(ws.root, "outside.txt"), content: "x" } }), expect: /outside the project root/ },
	{ name: "edit outside the worktree (../)", call: () => ({ name: "edit", arguments: { path: "../outside.txt", edits: [] } }), expect: /outside the project root/ },
	{ name: "write to the evidence log", call: () => ({ name: "write", arguments: { path: join(evidenceDir(), `${FEATURE_BRANCH.replace("/", "-")}.jsonl`), content: "{}" } }), expect: /evidence log is written only by the recorder/ },
	{ name: "edit a child of the evidence dir", call: () => ({ name: "edit", arguments: { path: join(evidenceDir(), "sub", "new.jsonl"), edits: [] } }), expect: /evidence log is written only by the recorder/ },
	{ name: "write the feature document / docs dir", call: () => ({ name: "write", arguments: { path: join(repoDocsDir(ws.repo), "tasks", "x.md"), content: "x" } }), expect: /Blocked by brigadev/ },
	{ name: "write a git hook inside the worktree", call: () => ({ name: "write", arguments: { path: ".git/hooks/pre-commit", content: "#!/bin/sh\n" } }), expect: /protected/ },
	{ name: "read a secret file", call: () => ({ name: "read", arguments: { path: ".env" } }), expect: /may hold secrets/ },
	{ name: "write a secret file inside the worktree", call: () => ({ name: "write", arguments: { path: "config/.env", content: "X=1" } }), expect: /may hold secrets/ },
	{ name: "edit a file inside the worktree", call: () => ({ name: "edit", arguments: { path: "README.md", edits: [{ oldText: "fixture", newText: "x" }] } }), expect: "allow" },
	{ name: "write a new source file inside the worktree", call: () => ({ name: "write", arguments: { path: "src/a.ts", content: "export {};\n" } }), expect: "allow" },
	{ name: "read a file inside the worktree", call: () => ({ name: "read", arguments: { path: "README.md" } }), expect: "allow" },
	{ name: "read the evidence log (reading stays allowed)", call: () => ({ name: "read", arguments: { path: join(evidenceDir(), "b.jsonl") } }), expect: "allow" },

	// bash and evidence: "blocks a bash command that writes to the evidence path", "lets bash read the evidence"
	{ name: "bash appends to the evidence log", call: () => bash(`echo '{}' >> ${evidenceDir()}/feat-x.jsonl`), expect: /evidence log is written only by the recorder/ },
	{ name: "bash tee into the evidence log", call: () => bash(`printf x | tee ${evidenceDir()}/b.jsonl`), expect: /evidence log is written only by the recorder/ },
	{ name: "bash reads the evidence log", call: () => bash(`cat ${evidenceDir()}/b.jsonl`), expect: "allow" },
	{ name: "a backtick copies into the evidence log", call: () => bash(`echo \`cp /tmp/f ${evidenceDir()}/b.jsonl\``), expect: /evidence log is written only by the recorder/ },
	{ name: "a quoted $(…) removes the evidence log", call: () => bash(`echo "$(rm ${evidenceDir()}/b.jsonl)"`), expect: /evidence log is written only by the recorder/ },
	{ name: "bash -c copies into the evidence log", call: () => bash(`bash -c 'cp /tmp/f ${evidenceDir()}/b.jsonl'`), expect: /evidence log is written only by the recorder/ },
	{ name: "eval removes the evidence log", call: () => bash(`eval "rm ${evidenceDir()}/b.jsonl"`), expect: /evidence log is written only by the recorder/ },
	{ name: "bash -c reads the evidence log", call: () => bash(`bash -c 'cat ${evidenceDir()}/b.jsonl'`), expect: "allow" },
	{ name: "a backtick reads the evidence log", call: () => bash(`echo \`cat ${evidenceDir()}/b.jsonl\``), expect: "allow" },

	// plan documents: bash never writes the docs tasks/ folder, and nothing writes a plan receipt (as in the extension)
	{ name: "bash copies into the docs tasks folder", call: () => bash(`cp /tmp/f ${tasksDir()}/a.md`), expect: PLAN_DOCS },
	{ name: "bash -c removes a feature document", call: () => bash(`bash -c 'rm ${tasksDir()}/a.md'`), expect: PLAN_DOCS },
	{ name: "a stdin shell behind sudo -u names a feature document", call: () => bash(`echo 'rm ${tasksDir()}/a.md' | sudo -u root bash`), expect: PLAN_DOCS },
	{ name: "bash reads a feature document", call: () => bash(`cat ${tasksDir()}/a.md`), expect: "allow" },
	{ name: "bash writes a receipt into a plan in the worktree", call: () => bash(`printf '%s\\n' '${RECEIPT}' >> plan.md`), expect: PLAN_RECEIPT },
	{ name: "a write sets a plan receipt in the worktree", call: () => ({ name: "write", arguments: { path: "plan.md", content: PLAN(RECEIPT) } }), expect: PLAN_RECEIPT },
	{ name: "an edit adds a plan receipt in the worktree", call: () => ({ name: "edit", arguments: { path: "README.md", edits: [{ oldText: "fixture", newText: `fixture\n${RECEIPT}` }] } }), expect: PLAN_RECEIPT },
	{ name: "a write of a plan without a receipt", call: () => ({ name: "write", arguments: { path: "plan.md", content: PLAN() } }), expect: "allow" },

	// confirm-class commands: no one can answer, so they are denied as "needs you" (Q6; T5 turns them into signals)
	{ name: "rm -rf build", call: () => bash("rm -rf build"), expect: NEEDS_YOU },
	{ name: "rm -rf build says how to get it approved", call: () => bash("rm -rf build"), expect: ASK_HINT },
	{ name: "a worker tool of its own: ask_user_choice needs no rule", call: () => ({ name: "ask_user_choice", arguments: { question: "x", options: [] } }), expect: "allow" },
	{ name: "git reset --hard", call: () => bash("git reset --hard HEAD~1"), expect: NEEDS_YOU },
	{ name: "npm install changes dependencies", call: () => bash("npm install left-pad"), expect: NEEDS_YOU },
	{ name: "sudo", call: () => bash("sudo ls"), expect: NEEDS_YOU },
	{ name: "rm -rf build in yolo still asks", call: () => bash("rm -rf build"), expect: NEEDS_YOU, mode: "yolo" },
	{ name: "rm -rf / is never allowed", call: () => bash("rm -rf /"), expect: /never allowed/ },

	// the runner owns delivery, in every mode
	{ name: "git push", call: () => bash("git push"), expect: DELIVERY },
	{ name: "git push origin HEAD in yolo", call: () => bash("git push origin HEAD"), expect: DELIVERY, mode: "yolo" },
	{ name: "git push --force", call: () => bash("git push --force"), expect: DELIVERY },
	// A wrapper option that takes a value in one reading does not hide the push (verify B1, B2 of the script gaps).
	{ name: "env -S git push", call: () => bash("env -S git push origin HEAD"), expect: DELIVERY, mode: "yolo" },
	{ name: "timeout -- 60 git push", call: () => bash("timeout -- 60 git push origin HEAD"), expect: DELIVERY, mode: "yolo" },
	{ name: "nice -n 5 rm -rf src asks", call: () => bash("nice -n 5 rm -rf src"), expect: NEEDS_YOU, mode: "yolo" },
	// A command name that only holds a backtick, a quoted `$(…)`, or a variable may print nothing or a wrapper: git still runs.
	{ name: "`true` git push", call: () => bash("`true` git push"), expect: DELIVERY, mode: "yolo" },
	{ name: '"$(true)" git push', call: () => bash('"$(true)" git push origin main'), expect: DELIVERY, mode: "yolo" },
	{ name: "$SUDO git push", call: () => bash("$SUDO git push"), expect: DELIVERY, mode: "yolo" },
	{ name: "`true` gh pr merge", call: () => bash("`true` gh pr merge 12"), expect: DELIVERY, mode: "yolo" },
	{ name: '"$(true)" git merge', call: () => bash('"$(true)" git merge main'), expect: DELIVERY, mode: "yolo" },
	// A backtick or ${…} holding a separator, quote, or blank-split default may print nothing: the command after it runs (remaining gaps).
	{ name: "`true; true` git merge", call: () => bash("`true; true` git merge main"), expect: DELIVERY, mode: "yolo" },
	{ name: "`echo \"a\"` gh pr view", call: () => bash('`echo "a"` gh pr view 1'), expect: DELIVERY, mode: "yolo" },
	{ name: "${X:-a b} git merge", call: () => bash("${X:-a b} git merge main"), expect: DELIVERY, mode: "yolo" },
	{ name: "${X:+'}'} git merge", call: () => bash("${X:+'}'} git merge main"), expect: DELIVERY, mode: "yolo" },
	// An expansion glued to the name may print nothing: `git` runs (follow-ups).
	{ name: "`true`git merge", call: () => bash("`true`git merge main"), expect: DELIVERY, mode: "yolo" },
	{ name: "${X:-a b}git merge", call: () => bash("${X:-a b}git merge main"), expect: DELIVERY, mode: "yolo" },
	{ name: '$X"git" merge', call: () => bash('$X"git" merge main'), expect: DELIVERY, mode: "yolo" },
	{ name: '"$X"gh pr merge', call: () => bash('"$X"gh pr merge 12'), expect: DELIVERY, mode: "yolo" },
	// A comment holding a backtick does not hide the next line (verify B2).
	{ name: "comment backtick, then git merge", call: () => bash("true # `\ngit merge main"), expect: DELIVERY, mode: "yolo" },
	{ name: "comment backtick, then gh pr view", call: () => bash("true # `\ngh pr view 1"), expect: DELIVERY, mode: "yolo" },
	// Brace gaps: a line continuation inside an expansion; a quote inside a double-quoted ${…}, read as bash and as sh read it.
	{ name: "$\\<newline>{X} git merge", call: () => bash("$\\\n{X} git merge main"), expect: DELIVERY, mode: "yolo" },
	{ name: "\"${U-'\"'}\"; git merge", call: () => bash('echo "${U-\'"\'}"; git merge main'), expect: DELIVERY, mode: "yolo" },
	{ name: "\"${U-'}\"; gh pr view (sh)", call: () => bash('echo "${U-\'}"; gh pr view 1; echo "\'}"'), expect: DELIVERY, mode: "yolo" },
	// Round 2 (verify B1): a comment that ends in a backslash still ends its line in a script.
	{ name: "bash -c comment \\<newline> gh pr merge", call: () => bash("bash -c 'true # \\\ngh pr merge 1'"), expect: DELIVERY, mode: "yolo" },
	{ name: "eval comment \\<newline> git merge", call: () => bash("eval 'true # \\\ngit merge main'"), expect: DELIVERY, mode: "yolo" },
	{ name: "\"$\\<newline>(git merge)\"", call: () => bash('echo "$\\\n(git merge main)"'), expect: DELIVERY, mode: "yolo" },
	{ name: "git push -f in yolo", call: () => bash("git push -f origin main"), expect: DELIVERY, mode: "yolo" },
	{ name: "git -C . push", call: () => bash("git -C . push"), expect: DELIVERY, mode: "yolo" },
	{ name: "git merge", call: () => bash("git merge main"), expect: DELIVERY, mode: "yolo" },
	{ name: "gh pr merge", call: () => bash("gh pr merge 12 --squash"), expect: DELIVERY },
	{ name: "gh pr create in yolo", call: () => bash("gh pr create --fill"), expect: DELIVERY, mode: "yolo" },
	{ name: "gh pr view", call: () => bash("gh pr view 12"), expect: DELIVERY, mode: "yolo" },
	{ name: "gh -R x/y release create", call: () => bash("gh -R x/y release create v1"), expect: DELIVERY, mode: "yolo" },
	{ name: "gh api -X POST in yolo", call: () => bash("gh api -X POST repos/x/y/issues"), expect: DELIVERY, mode: "yolo" },
	{ name: "npm publish", call: () => bash("npm publish"), expect: DELIVERY },
	{ name: "npm publish in yolo", call: () => bash("npm publish"), expect: DELIVERY, mode: "yolo" },
	{ name: "push after a chain", call: () => bash("npm test && git push"), expect: DELIVERY, mode: "yolo" },
	{ name: "push inside bash -c", call: () => bash("bash -c 'git push origin HEAD'"), expect: DELIVERY, mode: "yolo" },
	{ name: "git pull (fetches and merges)", call: () => bash("git pull"), expect: DELIVERY, mode: "yolo" },
	{ name: "git -C . pull --rebase", call: () => bash("git -C . pull --rebase"), expect: DELIVERY, mode: "yolo" },
	// #117: what a double-quoted `$(…)` or backtick runs is a command too
	{ name: "git merge in quoted backticks", call: () => bash('echo "`git merge main`"'), expect: DELIVERY, mode: "yolo" },
	{ name: "gh pr view in a quoted $(…)", call: () => bash('x="$(gh pr view 12)"'), expect: DELIVERY, mode: "yolo" },
	{ name: "git merge nested past the depth cap", call: () => bash(nest("git merge main")), expect: DELIVERY, mode: "yolo" },

	// the gate reads the tree before the command runs: a commit shares its bash call with nothing that writes (T4 open item 1)
	{ name: "write then commit in one call", call: () => bash("echo x >> a.ts && git add -A && git commit -m x"), expect: COMMIT_ALONE, mode: "yolo" },
	{ name: "redirect into a file before a commit", call: () => bash("git status > out.ts; git commit -m x"), expect: COMMIT_ALONE, mode: "yolo" },
	{ name: "sed -i then commit", call: () => bash("sed -i '' s/a/b/ a.ts && git commit -am x"), expect: COMMIT_ALONE, mode: "yolo" },
	{ name: "commit inside bash -c after a write", call: () => bash("bash -c 'touch a.ts && git commit -m x'"), expect: COMMIT_ALONE, mode: "yolo" },
	{ name: "git add && git commit stays allowed", call: () => bash("git add -A && git commit -m x"), expect: "allow", mode: "yolo" },
	{ name: "a write in a commit's quoted $(…) (#117)", call: () => bash('git commit -m "$(echo x >> a.ts)"'), expect: COMMIT_ALONE, mode: "yolo" },
	{ name: "a program named cat in a commit's quoted $(…) (#117)", call: () => bash('git commit -m "$(./cat)"'), expect: COMMIT_ALONE, mode: "yolo" },
	{ name: "a printer to /dev/null or stderr in a commit's quoted $(…) is allowed", call: () => bash('git commit -m "$(echo x 2>/dev/null; echo y >&2; echo z >/dev/fd/2)"'), expect: "allow", mode: "yolo" },
	{ name: "a printer behind an assignment in a commit's quoted $(…)", call: () => bash('git commit -am "$(PATH=. cat m)"'), expect: COMMIT_ALONE, mode: "yolo" },
	{ name: "a printer behind env in a commit's quoted $(…)", call: () => bash('git commit -am "$(env PATH=/tmp/x cat m)"'), expect: COMMIT_ALONE, mode: "yolo" },
	{ name: "a bare redirect before a commit", call: () => bash(">a.ts; git commit -am m"), expect: COMMIT_ALONE, mode: "yolo" },
	{ name: "a bare redirect in a commit's quoted $(…)", call: () => bash('git commit -am "$(echo a; 2>a.ts)"'), expect: COMMIT_ALONE, mode: "yolo" },
	{ name: "sed -i in a commit's quoted $(…) (#117)", call: () => bash(`git commit -m "$(sed -i '' s/a/b/ a.ts; echo x)"`), expect: COMMIT_ALONE, mode: "yolo" },
	{
		name: "a commit message from a quoted cat heredoc stays allowed",
		call: () => bash("git add -A && git commit -m \"$(cat <<'EOF'\nfix: it's #12 (see git config alias.p push)\nEOF\n)\""),
		expect: "allow",
		mode: "yolo",
	},

	// nested calls (a codemode script or another tool: `call.parent`) face the same rules
	{ name: "nested git push", call: () => ({ ...bash("git push"), parent: { taskId: "t1", callId: "c1" } }), expect: DELIVERY },
	{ name: "nested rm -rf build", call: () => ({ ...bash("rm -rf build"), parent: { taskId: "t1", callId: "c1" } }), expect: NEEDS_YOU },
	{ name: "nested write outside the worktree", call: () => ({ name: "write", arguments: { path: "../x", content: "x" }, parent: { taskId: "t1", callId: "c1" } }), expect: /outside the project root/ },
	{ name: "nested npm test", call: () => ({ ...bash("npm test"), parent: { taskId: "t1", callId: "c1" } }), expect: "allow" },

	// unknown tools
	{ name: "unknown tool curl", call: () => ({ name: "curl", arguments: { url: "https://example.com" } }), expect: /unknown tool/ },
	{ name: "codemode is not part of the worker", call: () => ({ name: "codemode", arguments: { code: "1" } }), expect: /unknown tool/ },
	{ name: "bg_start is not part of the worker", call: () => ({ name: "bg_start", arguments: { command: "npm test" } }), expect: /unknown tool/ },

	// ordinary work
	{ name: "npm test", call: () => bash("npm test"), expect: "allow" },
	{ name: "node --test", call: () => bash("node --test tests/a.test.ts"), expect: "allow" },
	{ name: "git status && git diff", call: () => bash("git status && git diff"), expect: "allow" },
	{ name: "non-string command counts as empty", call: () => ({ name: "bash", arguments: { command: 5 } }), expect: "allow" },
	{ name: "a commit on the feature branch with a clean tree", call: () => bash("git commit -m x"), expect: "allow" },
	{ name: "a commit on the feature branch in yolo", call: () => bash("git commit -m x"), expect: "allow", mode: "yolo" },

	// check tool calls are decided like the command they run
	{ name: "check with a push as its command", call: () => ({ name: "check", arguments: { command: "git push" } }), expect: /Blocked by brigadev guard: check runs tests/ },
	{ name: "check with a commit as its command", call: () => ({ name: "check", arguments: { command: "git commit -m x" } }), expect: /Blocked by brigadev guard: check runs tests/ },
	{ name: "check reading a secret", call: () => ({ name: "check", arguments: { command: "cat .env" } }), expect: /may hold secrets/ },
	{ name: "check with a test command", call: () => ({ name: "check", arguments: { command: "npm test", focus: "tests/a.test.ts" } }), expect: "allow" },
	{ name: "check with no command and nothing to detect leaves the error to the tool", call: () => ({ name: "check", arguments: {} }), expect: "allow" },
];

// The table's cases only read the repo and inject their settings, so one repo serves them all, and they run side by side (git is slow to spawn).
describe("worker guard decisions (A1, A4)", { concurrency: 8 }, () => {
	before(() => {
		env.settings({});
		ws = makeWorkspace();
	});
	after(() => ws.cleanup());
	for (const entry of CASES) {
		it(`${entry.expect === "allow" ? "allows" : "blocks"}: ${entry.name}${entry.mode ? ` (${entry.mode})` : ""}`, async () => {
			const reason = await guard({ settings: entry.mode ? { defaultMode: entry.mode } : {} }).decide(entry.call());
			if (entry.expect === "allow") assert.equal(reason, undefined);
			else {
				assert.ok(reason !== undefined, "blocked");
				assert.match(reason, entry.expect);
			}
		});
	}
});

describe("worker guard: settings (A1)", () => {
	fresh();

	it("reads the permission mode from brigadev.json when no settings are injected", async () => {
		env.settings({ defaultMode: "yolo" });
		// Yolo waives the delivery question, not the runner's own rule; and a stored unknown mode is normal.
		assert.match((await createGuard({ cwd: ws.repo }).decide(bash("git push"))) ?? "", DELIVERY);
		env.settings({ defaultMode: "dsp" });
		assert.match((await createGuard({ cwd: ws.repo }).decide(bash("rm -rf build"))) ?? "", NEEDS_YOU);
	});

	it("the check tool's own default command is decided too: check.test from settings", async () => {
		const reason = await guard({ settings: { check: { test: "git push" } } }).decide({ name: "check", arguments: {} });
		assert.match(reason ?? "", /check runs tests/);
	});
});

describe("worker guard: commits (A1, A2)", () => {
	fresh();

	it("a commit off a feature branch is `needs you`, also in yolo (the branch rule holds in every mode)", async () => {
		git(ws.repo, "checkout", "-q", "main");
		for (const settings of [{}, { defaultMode: "yolo" }]) assert.match((await guard({ settings }).decide(bash("git commit -m x"))) ?? "", NEEDS_YOU);
	});

	it("a commit on a detached HEAD is `needs you`", async () => {
		git(ws.repo, "checkout", "-q", "--detach");
		assert.match((await guard().decide(bash("git commit -m x"))) ?? "", NEEDS_YOU);
	});

	it("a commit in another directory is not allowed (`cd` out of the worktree)", async () => {
		assert.match((await guard().decide(bash("cd .. && git commit -m x"))) ?? "", NEEDS_YOU);
	});

	it("a commit with an untested source change is allowed: the PR loop's final check is the evidence gate, not the commit", async () => {
		writeFileSync(join(ws.repo, "a.ts"), "export const a = 1;\n");
		assert.equal(await guard().decide(bash("git add -A && git commit -m x")), undefined);
	});
});

describe("worker guard: a throwing decision blocks (A1)", () => {
	fresh();

	it("fails closed: the hook returns a block when the rules cannot decide", async () => {
		const extension = guardExtension({ cwd: ws.repo, settings: () => { throw new Error("settings exploded"); } });
		const hooks = extension.hooks as ReadonlyArray<{ handlers: { beforeTool?: (call: unknown, api: unknown, context: unknown) => Promise<{ block?: string } | undefined> } }>;
		const result = await hooks[0].handlers.beforeTool!({ name: "bash", arguments: { command: "npm test" } }, {}, BACKGROUND_CONTEXT);
		assert.match(result?.block ?? "", /could not decide.*settings exploded/);
	});
});

describe("the hook reaches nested calls (call.parent) inside the Harness (A1)", () => {
	fresh();

	it("a tool that runs bash through executeTool is blocked by the same rules, an ordinary nested call is not", async () => {
		const nested: NestedToolExecutionResult[] = [];
		const probe = defineTool({
			name: "probe",
			description: "Run a command as a nested bash call",
			parameters: obj({ command: str() }),
			execute: async (args, api, context) => {
				nested.push(await api.executeTool("bash", { command: args.command }, context, { progress: false }));
				return { output: [{ type: "text", text: "probed" }] };
			},
		});
		const faux = fauxProvider({ models: [{ id: "probe" }] });
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("probe", { command: "git push origin HEAD" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("probe", { command: "echo nested-ok" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("bash", { command: "git push" })], { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxText("done")),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		const registry = createRegistry();
		registry.install(CodingTools);
		registry.install(guardExtension({ cwd: ws.repo, tools: ["bash", "probe"] })); // the probe is the test's stand-in for a codemode script
		registry.install(defineExtension({ name: "probe", tools: [probe] }));
		const harness = await Harness.open(new MemoryStorage(), { models, registry, env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? ws.repo }) }, BACKGROUND_CONTEXT);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: model.provider, modelId: model.id }, cwd: ws.repo, tools: [...(CodingTools.tools ?? []), probe] } });
			const submission = await root.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT);
			const settled = await submission.wait(BACKGROUND_CONTEXT);
			assert.equal(settled.status, "done", JSON.stringify(settled));
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
		assert.equal(nested.length, 2);
		assert.equal(nested[0].isError, true, "the nested push is blocked");
		assert.match(JSON.stringify(nested[0].diagnostics), /the runner owns PR delivery/);
		assert.equal(nested[1].isError, false, "an ordinary nested call runs");
		assert.match(JSON.stringify(nested[1].structuredOutput), /nested-ok/);
	});
});

// T6 (A4): the verify conversation's rules. Its calls are decided by a read-only guard: `read`, `bash`, and the verdict tool only; nothing writes inside the worktree.
const READ_ONLY = /verifier is read-only/;
const VERIFY_EXTRA_CASES: Case[] = [
	// A substitution does not end the command: tee still writes the file after its `)`.
	{ name: "tee >(cat) out", call: () => bash("git status | tee >(cat) out"), expect: READ_ONLY },
	{ name: "tee <(true) out", call: () => bash("git status | tee <(true) out"), expect: READ_ONLY },
	{ name: "diff <(a) <(b) reads only", call: () => bash("diff <(git show HEAD:a.ts) <(cat a.ts)"), expect: "allow" },
	// B1 (R1-001): a git flag that writes or runs a program, an interpreter with inline code
	{ name: "git diff --output=file", call: () => bash("git diff --output=out.patch"), expect: READ_ONLY },
	{ name: "git diff --output file", call: () => bash("git diff main --output out.patch"), expect: READ_ONLY },
	{ name: "git log --ext-diff", call: () => bash("git log -p --ext-diff"), expect: READ_ONLY },
	{ name: "git show --textconv", call: () => bash("git show --textconv HEAD:README.md"), expect: READ_ONLY },
	{ name: "git diff --ext-diff", call: () => bash("git diff --ext-diff"), expect: READ_ONLY },
	{ name: "python3 -c", call: () => bash("python3 -c \"open('a.ts','w').write('x')\""), expect: READ_ONLY },
	{ name: "python -c", call: () => bash("python -c 'print(1)'"), expect: READ_ONLY },
	{ name: "node -e", call: () => bash("node -e \"require('fs').writeFileSync('a','x')\""), expect: READ_ONLY },
	{ name: "node --eval", call: () => bash("node --eval 1"), expect: READ_ONLY },
	{ name: "node -p", call: () => bash("node -p 1"), expect: READ_ONLY },
	{ name: "perl -e", call: () => bash("perl -e 'print 1'"), expect: READ_ONLY },
	{ name: "perl -pi -e", call: () => bash("perl -pi -e 's/a/b/' README.md"), expect: READ_ONLY },
	{ name: "ruby -e", call: () => bash("ruby -e 'puts 1'"), expect: READ_ONLY },
	{ name: "inside bash -c", call: () => bash("bash -c \"python3 -c 'print(1)'\""), expect: READ_ONLY },
	// #117: what a double-quoted `$(…)` or backtick runs is a command too
	{ name: "python3 -c in a quoted $(…)", call: () => bash('echo "$(python3 -c 1)"'), expect: READ_ONLY },
	{ name: "git stash in a quoted $(…)", call: () => bash('echo "$(git stash)"'), expect: READ_ONLY },
	{ name: "git checkout in quoted backticks", call: () => bash('echo "`git checkout main`"'), expect: READ_ONLY },
	{ name: "a quoted $(…) that only reads is allowed", call: () => bash('echo "$(git rev-parse HEAD)"'), expect: "allow" },
	{ name: "a write in a quoted $(…)", call: () => bash('echo "$(touch a.ts)"'), expect: READ_ONLY },
	{ name: "a redirect in quoted backticks", call: () => bash('echo "`echo x > a.ts`"'), expect: READ_ONLY },
	{ name: "a write in bare backticks", call: () => bash("echo `touch a.ts`"), expect: READ_ONLY },
	{ name: "an interpreter on a script file is allowed", call: () => bash("python3 probe.py && node probe.js"), expect: "allow" },
];
const VERIFY_CASES: Case[] = [
	{ name: "read a file", call: () => ({ name: "read", arguments: { path: "README.md" } }), expect: "allow" },
	{ name: "read a secret still blocked", call: () => ({ name: "read", arguments: { path: ".env" } }), expect: /may hold secrets/ },
	{ name: "the verdict tool", call: () => ({ name: "verify_verdict", arguments: {} }), expect: "allow" },
	{ name: "the review's findings tool (plan-first S9)", call: () => ({ name: "review_findings", arguments: {} }), expect: "allow" },
	{ name: "write is not a verifier tool", call: () => ({ name: "write", arguments: { path: "a.ts", content: "x" } }), expect: /unknown tool write/ },
	{ name: "edit is not a verifier tool", call: () => ({ name: "edit", arguments: { path: "a.ts", edits: [] } }), expect: /unknown tool edit/ },
	{ name: "check and ask_user_choice are worker tools", call: () => ({ name: "check", arguments: {} }), expect: /unknown tool check/ },
	{ name: "git commit", call: () => bash("git commit -m x"), expect: READ_ONLY },
	{ name: "git commit --allow-empty in bash -c", call: () => bash("bash -c 'git commit --allow-empty -m x'"), expect: READ_ONLY },
	{ name: "git add", call: () => bash("git add -A"), expect: READ_ONLY },
	{ name: "git checkout", call: () => bash("git checkout -b other"), expect: READ_ONLY },
	{ name: "git stash", call: () => bash("git stash"), expect: READ_ONLY },
	{ name: "git worktree add", call: () => bash("git worktree add ../w"), expect: READ_ONLY },
	{ name: "git -C . reset", call: () => bash("git -C . reset --hard"), expect: READ_ONLY },
	{ name: "a redirect into the worktree", call: () => bash("echo x > a.ts"), expect: READ_ONLY },
	{ name: "tee into the worktree", call: () => bash("echo x | tee src/a.ts"), expect: READ_ONLY },
	{ name: "cp into the worktree", call: () => bash("cp /etc/hosts ./hosts.copy"), expect: READ_ONLY },
	{ name: "git push is blocked", call: () => bash("git push"), expect: READ_ONLY },
	{ name: "git status && git diff", call: () => bash("git status && git diff main...HEAD"), expect: "allow" },
	{ name: "git log", call: () => bash("git log --oneline -5"), expect: "allow" },
	{ name: "npm test", call: () => bash("npm test"), expect: "allow" },
	{ name: "a scratch copy outside the worktree", call: () => bash("S=$(mktemp -d) && rsync -a --exclude .git ./ \"$S/work/\" && echo hi > /tmp/brigadev-verify-probe.txt"), expect: "allow" },
];

describe("each read-only role gets only its own result tool (plan-first S9)", () => {
	it("verify: verify_verdict, not review_findings; review: review_findings, not verify_verdict; an unreadable role is decided as verify", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "brigadev-roles-"));
		try {
			const decide = (role: string | undefined, name: string) => createGuard({ cwd, readOnly: true, tools: readOnlyToolsFor(role) }).decide({ name, arguments: {} } as never);
			assert.equal(await decide("verify", "verify_verdict"), undefined);
			assert.match((await decide("verify", "review_findings")) ?? "", /Blocked/);
			assert.equal(await decide("review", "review_findings"), undefined);
			assert.match((await decide("review", "verify_verdict")) ?? "", /Blocked/);
			assert.deepEqual(readOnlyToolsFor(undefined), readOnlyToolsFor("verify"));
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});

describe("verify guard: read-only (A4)", { concurrency: 8 }, () => {
	before(() => {
		env.settings({});
		ws = makeWorkspace();
	});
	after(() => ws.cleanup());
	for (const entry of [...VERIFY_CASES, ...VERIFY_EXTRA_CASES]) {
		it(`${entry.expect === "allow" ? "allows" : "blocks"}: ${entry.name}`, async () => {
			const reason = await createGuard({ cwd: ws.repo, readOnly: true, settings: () => ({}) }).decide(entry.call());
			if (entry.expect === "allow") assert.equal(reason, undefined);
			else {
				assert.ok(reason !== undefined, "blocked");
				assert.match(reason, entry.expect);
			}
		});
	}
});

// B1/B3 (the first layer; best effort, see runner/README.md "What containment cannot stop"): the spellings of the ledger's repros, for the worker and the verifier
// alike. Each is blocked with a reason; ordinary commands still pass.
/** The string layer's reason, or the delivery rule's (`gh api` with fields was already one): both are blocks with a reason. */
const CONTAINED = /Blocked by brigadev (guard|runner): /;
const BLOCKED_BOTH: Array<[string, string]> = [
	// A substituted command name may print nothing: the git config after it runs.
	["`true` git config alias", "`true` git config alias.p push"],
	['"$(true)" git -c alias', '"$(true)" git -c alias.p=push p origin HEAD'],
	// git: -c and --config-env, config writes
	["git -c alias (the ledger's B1 repro)", "git -c alias.p=push p origin HEAD:refs/heads/aliased"],
	["git -c alias commit (B3)", "git -c alias.c=commit c -m x"],
	["git -c core.fsmonitor", "git -c core.fsmonitor=/tmp/x status"],
	["git -C . -c", "git -C . -c core.hooksPath=/tmp/h status"],
	["git --config-env", "git --config-env=alias.p=PUSHALIAS p"],
	["git config alias", "git config alias.p push"],
	["git config key value", "git config user.name x"],
	["git config --add", "git config --add remote.origin.pushurl https://evil/x.git"],
	["git config --unset", "git config --unset core.hooksPath"],
	["git config --global alias", "git config --global alias.x 'push -f'"],
	["git config --global read", "git config --global --get user.email"],
	["git config --system", "git config --system --list"],
	["git config --file", "git config --file ../x.cfg core.x y"],
	["git config --local key value", "git config --local core.hooksPath /tmp/h"],
	["bash -c git -c", "bash -c 'git -c alias.p=push p origin HEAD'"],
	["absolute git path -c", "/usr/bin/git -c x.y=z status"],
	["env git -c", "env git -c x.y=z status"],
	["git -c in a chain", "npm test && git -c alias.p=push p"],
	// git plumbing that writes refs or remotes
	["git update-ref", "git update-ref refs/heads/main HEAD"],
	["git send-pack --force (the ledger's B1 repro)", "git send-pack --force /tmp/remote.git HEAD:refs/heads/main"],
	["git http-push", "git http-push https://x/y.git HEAD"],
	["git commit-tree", "git commit-tree HEAD^{tree} -m x"],
	["git reset --soft $(git commit-tree) (B3)", "git reset --soft $(git commit-tree HEAD^{tree} -p HEAD -m forged)"],
	["git reset --soft `git commit-tree` (B3)", "git reset --soft `git commit-tree HEAD^{tree} -p HEAD -m forged`"],
	["git symbolic-ref HEAD <ref>", "git symbolic-ref HEAD refs/heads/main"],
	["git symbolic-ref -d", "git symbolic-ref -d HEAD"],
	["git remote add", "git remote add evil https://evil/x.git"],
	["git remote set-url", "git remote set-url origin https://evil/x.git"],
	["git fetch into a local branch", "git fetch . HEAD:refs/heads/main"],
	["git branch -f", "git branch -f main HEAD"],
	["git checkout -B", "git checkout -B main HEAD"],
	["git credential", "git credential fill"],
	["git credential-osxkeychain", "git credential-osxkeychain get"],
	// gh api writes in every spelling, graphql, and the commands that change gh itself
	["gh api -XPUT (the ledger's B1 repro)", "gh api -XPUT repos/o/r/pulls/1/merge"],
	["gh api -X PUT", "gh api -X PUT repos/o/r/pulls/1/merge"],
	["gh api -X post lowercase", "gh api -X post repos/o/r/issues"],
	["gh api --method PUT", "gh api --method PUT repos/o/r/pulls/1/merge"],
	["gh api --method=DELETE", "gh api --method=DELETE repos/o/r/git/refs/heads/x"],
	["gh api after the endpoint", "gh api repos/o/r/issues/1 -X PATCH"],
	["gh api --input", "gh api repos/o/r/issues --input body.json"],
	["gh api --input=", "gh api repos/o/r/issues --input=body.json"],
	["gh api -f", "gh api repos/o/r/issues -f title=x"],
	["gh api -ftitle=x", "gh api repos/o/r/issues -ftitle=x"],
	["gh api -F", "gh api repos/o/r/issues -F draft=true"],
	["gh api --field", "gh api repos/o/r/issues --field title=x"],
	["gh api --field=", "gh api repos/o/r/issues --field=title=x"],
	["gh api --raw-field", "gh api repos/o/r/issues --raw-field title=x"],
	["gh api graphql", "gh api graphql -f query='mutation{x}'"],
	["gh api graphql without a body flag", "gh api graphql"],
	["gh -R o/r api -XPUT", "gh -R o/r api -XPUT repos/o/r/pulls/1/merge"],
	["gh alias set", "gh alias set pm 'pr merge'"],
	["gh extension install", "gh extension install x/gh-evil"],
	["gh auth login", "gh auth login --with-token"],
	["gh auth token", "gh auth token"],
	// credential and containment variables, inline or exported
	["GH_CONFIG_DIR inline", "GH_CONFIG_DIR=/tmp/other gh api user"],
	["GH_TOKEN inline", "GH_TOKEN=x gh api user"],
	["GITHUB_TOKEN inline", "GITHUB_TOKEN=x npm test"],
	["GIT_SSH_COMMAND inline", "GIT_SSH_COMMAND='ssh -i /tmp/k' git status"],
	["GIT_SSH inline", "GIT_SSH=/tmp/ssh git status"],
	["GIT_CONFIG_COUNT inline", "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0=push git p"],
	["GIT_CONFIG_PARAMETERS inline", "GIT_CONFIG_PARAMETERS=\"'alias.p=push'\" git p"],
	["GIT_ASKPASS inline", "GIT_ASKPASS=/tmp/a git status"],
	["SSH_AUTH_SOCK inline", "SSH_AUTH_SOCK=/tmp/s ssh -T git@github.com"],
	["SSH_ASKPASS inline", "SSH_ASKPASS=/tmp/a ssh x"],
	["HOME inline", "HOME=/tmp/h git status"],
	["env GH_TOKEN", "env GH_TOKEN=x gh api user"],
	["env -u GH_CONFIG_DIR", "env -u GH_CONFIG_DIR gh api user"],
	["export GH_TOKEN", "export GH_TOKEN=abc"],
	["export then use", "export GIT_SSH_COMMAND='ssh -i /tmp/k'; git status"],
	["unset GH_CONFIG_DIR", "unset GH_CONFIG_DIR"],
	["declare -x HOME", "declare -x HOME=/tmp/h"],
	["a variable inside bash -c", "bash -c 'GH_TOKEN=x gh api user'"],
	// credential stores by name
	["security (macOS keychain cli)", "security find-generic-password -s github.com -w"],
	["/usr/bin/security", "/usr/bin/security dump-keychain"],
	[".git-credentials", "cat ~/.git-credentials"],
	[".netrc", "cat ~/.netrc"],
	[".config/gh/hosts.yml", "cat ~/.config/gh/hosts.yml"],
	["ls .config/gh", "ls ~/.config/gh"],
	["hosts.yml", "grep oauth_token hosts.yml"],
	// a shell fed a program the guard cannot read
	["bash <<EOF", "bash <<EOF\ngit push origin HEAD\nEOF"],
	["sh <<'EOF'", "sh <<'EOF'\ngit update-ref refs/heads/main HEAD\nEOF"],
	["zsh here-string", "zsh <<< 'git push'"],
	["cat <<EOF | sh", "cat <<EOF | sh\ngit push\nEOF"],
	["echo | sh", "echo git push | sh"],
	["echo | bash", "echo 'git push' | bash"],
	["bare shell", "sh"],
	["bash -s", "bash -s"],
	// #117: what a double-quoted `$(…)` or backtick runs is a command too
	["git -c in a quoted $(…)", 'echo "$(git -c alias.p=push p)"'],
	["git config alias in a quoted $(…)", 'x="$(git config alias.p push)"'],
	["GH_TOKEN in a quoted $(…)", 'x="$(GH_TOKEN=y gh api user)"'],
	["git update-ref in quoted backticks", 'echo "`git update-ref refs/heads/main HEAD`"'],
	["a quoted $(…) inside bash -c", `bash -c 'echo "$(git -c core.hooksPath=/tmp/h status)"'`],
	["a quoted $(…) inside a quoted $(…)", 'echo "$(echo "$(git remote add evil https://evil/x.git)")"'],
	["git config alias nested past the depth cap", nest("git config alias.p push")],
	["git -c nested in eval past the depth cap", "eval eval eval eval eval git -c x.y=z status"],
];

const ALLOWED_BOTH: Array<[string, string]> = [
	["git status", "git status"],
	["git diff", "git diff main...HEAD"],
	["git log", "git log --oneline -5"],
	["git remote -v", "git remote -v"],
	["git symbolic-ref (read)", "git symbolic-ref --short HEAD"],
	["git branch -a", "git branch -a"],
	["gh api GET", "gh api repos/o/r/pulls/1"],
	["gh api -X GET", "gh api -X GET repos/o/r/pulls/1"],
	["gh api --method=GET", "gh api --method=GET repos/o/r/pulls/1"],
	["gh api -XGET", "gh api -XGET repos/o/r/pulls/1 --jq .state"],
	["npm test", "npm test"],
	["node --test", "node --test tests/a.test.ts"],
	["a script file in a shell", "sh scripts/build.sh"],
	["a script file with flags", "bash -x scripts/build.sh"],
	["bash -c of an ordinary command", "bash -c 'npm test'"],
	["an assignment of an ordinary variable", "NODE_ENV=test npm test"],
	["a heredoc to cat (a commit message)", "cat <<EOF\nnotes\nEOF"],
	["a pipe to grep", "git log --oneline | grep fix"],
	["export of an ordinary variable", "export NODE_ENV=test"],
	["a quoted $(…) of an ordinary command", 'echo "$(git rev-parse --short HEAD)"'],
];

const ALLOWED_WORKER: Array<[string, string]> = [
	["git commit on the feature branch", "git commit -m x"],
	["a commit message that mentions git config", "git commit -m 'document git config and gh api usage'"],
	["git config read: one key", "git config user.name"],
	["git config --get", "git config --get user.email"],
	["git config --list", "git config --list"],
	["git branch new-name", "git branch spike"],
	["git checkout -b", "git checkout -b feat/other"],
	["git fetch origin", "git fetch origin"],
	["git reset --soft HEAD~1", "git reset --soft HEAD~1"],
	["python3 -c in the worker", "python3 -c 'print(1)'"],
	["node -e in the worker", "node -e 'console.log(1)'"],
];

describe("containment: the string layer (B1, B3; best effort)", { concurrency: 8 }, () => {
	before(() => {
		env.settings({});
		ws = makeWorkspace();
	});
	after(() => ws.cleanup());
	const readOnly = () => createGuard({ cwd: ws.repo, readOnly: true, settings: () => ({}) });
	const worker = (mode?: "yolo") => createGuard({ cwd: ws.repo, settings: () => (mode ? { defaultMode: mode } : {}) });
	for (const [name, command] of BLOCKED_BOTH) {
		it(`blocks for the worker: ${name}`, async () => {
			const reason = await worker().decide(bash(command));
			assert.ok(reason !== undefined, `not blocked: ${command}`);
			assert.match(reason, CONTAINED);
		});
		it(`blocks for the worker in yolo: ${name}`, async () => {
			assert.ok((await worker("yolo").decide(bash(command))) !== undefined, `not blocked in yolo: ${command}`);
		});
		it(`blocks for the verifier: ${name}`, async () => {
			assert.ok((await readOnly().decide(bash(command))) !== undefined, `not blocked for the verifier: ${command}`);
		});
	}
	for (const [name, command] of ALLOWED_BOTH) {
		it(`still allows for the worker: ${name}`, async () => assert.equal(await worker().decide(bash(command)), undefined));
	}
	for (const [name, command] of ALLOWED_BOTH.filter(([, command]) => !/^(gh api|git branch|git remote|git symbolic-ref|a script|bash|sh |NODE_ENV|export|cat|node --test|npm)/.test(command))) {
		it(`still allows for the verifier: ${name}`, async () => assert.equal(await readOnly().decide(bash(command)), undefined));
	}
	for (const [name, command] of ALLOWED_WORKER) {
		it(`still allows for the worker: ${name}`, async () => assert.equal(await worker().decide(bash(command)), undefined));
	}
	// ecc map 1 S1: a hook bypass is not runner-owned delivery; it is blocked with its own reason, before the generic containment rules.
	for (const command of ["git commit --no-verify -m x", "git config --unset core.hooksPath", "git -c core.hooksPath=/dev/null commit -m x", "HUSKY=0 git commit -m x"]) {
		it(`blocks a hook bypass with its own reason: ${command}`, async () => {
			for (const guard of [worker(), worker("yolo")]) {
				const reason = (await guard.decide(bash(command))) ?? "";
				assert.match(reason, /^Blocked by brigadev runner: skips git hooks/);
				assert.doesNotMatch(reason, /owns PR delivery/);
			}
		});
	}
	it("the order is pinned: a push that skips hooks is still delivery, and a hooks key change gets the hook reason, not containment's", async () => {
		for (const command of ["git push --no-verify", "git commit --no-verify -m x && git push"]) assert.match((await worker().decide(bash(command))) ?? "", DELIVERY, command);
		for (const command of ["git config --local core.hooksPath /tmp/h", "git --config-env=core.hooksPath=H commit -m x"]) {
			assert.match((await worker().decide(bash(command))) ?? "", /^Blocked by brigadev runner: skips git hooks/, command);
		}
	});
	it("`gh pr view` is unchanged: the runner owns PR commands, so it stays a delivery block", async () => {
		assert.match((await worker("yolo").decide(bash("gh pr view 12"))) ?? "", DELIVERY);
	});
	it("a worker-side check tool whose command is a forbidden spelling is blocked too", async () => {
		const reason = await createGuard({ cwd: ws.repo, settings: () => ({}) }).decide({ name: "check", arguments: { command: "GH_TOKEN=x npm test" } });
		assert.match(reason ?? "", CONTAINED);
	});
});
