import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { childLaunch, type ChildLaunchInput } from "../lib/child-launch.ts";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { LAUNCHER_PACKAGE_ENV } from "../lib/launcher.mjs";
import { CHILD_ENV, EVIDENCE_EXTENSION_PATH, GUARD_EXTENSION_PATH, PACKAGE_ROOT, STRUCTURED_OUTPUT_EXTENSION_PATH } from "../lib/runtime.ts";
import { STRUCTURED_OUTPUT_TOOL } from "../lib/structured-output.ts";

const input = (over: Partial<ChildLaunchInput> = {}): ChildLaunchInput => ({
	agent: { name: "brigadev-explore", writer: false },
	allowedEditSurfaces: undefined,
	route: { model: undefined, thinking: undefined },
	cwd: "/work/repo",
	parentEnv: { PATH: "/usr/bin" },
	taskText: "## Task\nmap the code",
	...over,
});

const pairs = (args: string[], flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));

describe("childLaunch: a child can never ask for permission and hang (S0)", () => {
	const variants: Array<[string, Partial<ChildLaunchInput>]> = [
		["read-only", {}],
		["writer with surfaces", { agent: { name: "w", writer: true }, allowedEditSurfaces: ["lib/a.ts"] }],
		["routed model and tools", { route: { model: "anthropic/x", thinking: "high" }, agent: { name: "t", writer: false, tools: ["read", "grep"] } }],
		["structured output", { structured: true, agent: { name: "s", writer: false, outputSchema: "/schemas/s.json" } }],
		["system prompt", { systemPromptPath: "/tmp/system.md" }],
		["parent env says it is not a child", { parentEnv: { [CHILD_ENV.CHILD]: "0" } }],
	];
	for (const [name, over] of variants) {
		// JSON mode runs the supplied prompt and exits; stdin is not connected, and a child extension's UI request has no UI
		// to go to (the child's guard denies instead of confirming), so nothing a child asks can wait for a person.
		it(`JSON mode without a session, guard + evidence, no stdin, child env: ${name}`, () => {
			const { args, env, stdio } = childLaunch(input(over));
			assert.deepEqual(args.slice(0, 3), ["--mode", "json", "--no-session"]);
			assert.ok(!args.includes("rpc") && !args.includes("-p") && !args.includes("--print"));
			assert.ok(!args.includes("--no-extensions"), "the user's own extensions still load");
			assert.deepEqual(pairs(args, "-e").slice(0, 2), [GUARD_EXTENSION_PATH, EVIDENCE_EXTENSION_PATH]);
			assert.deepEqual(stdio, ["ignore", "pipe", "pipe"]);
			assert.equal(env[CHILD_ENV.CHILD], "1");
		});

		it(`the task is the only positional argument, after the option terminator: ${name}`, () => {
			const { args } = childLaunch(input(over));
			assert.deepEqual(args.slice(-2), ["--", "## Task\nmap the code"]);
			// Before `--`, every argument is a flag or the value of a value-taking flag: no bare positional.
			const options = args.slice(0, -2);
			const valueFlags = new Set(["--mode", "-e", "--model", "--thinking", "--tools", "--append-system-prompt"]);
			assert.deepEqual(options.filter((a, i) => !a.startsWith("-") && !valueFlags.has(options[i - 1])), []);
		});
	}
});

describe("childLaunch: arguments", () => {
	it("S12: every child launches with --no-skills (skills travel by path in the task), and keeps project context files", () => {
		for (const over of [{}, { agent: { name: "w", writer: true }, allowedEditSurfaces: ["lib/a.ts"] }, { systemPromptPath: "/tmp/s.md" }, { structured: true, agent: { name: "s", writer: false, outputSchema: "/s.json" } }] as Array<Partial<ChildLaunchInput>>) {
			const { args } = childLaunch(input(over));
			assert.equal(args.filter((a) => a === "--no-skills").length, 1);
			assert.ok(args.indexOf("--no-skills") < args.indexOf("--"), "it is an option, not part of the task");
			assert.ok(!args.includes("--no-context-files") && !args.includes("-nc"), "AGENTS.md conventions still reach workers");
		}
	});

	it("puts the system prompt flag before the task", () => {
		const { args } = childLaunch(input({ systemPromptPath: "/tmp/system.md" }));
		assert.deepEqual(args.slice(-4), ["--append-system-prompt", "/tmp/system.md", "--", "## Task\nmap the code"]);
	});

	it("a task that starts with a dash or an @ is still just the message", () => {
		assert.deepEqual(childLaunch(input({ taskText: "-p @file" })).args.slice(-2), ["--", "-p @file"]);
	});

	it("omits the system prompt flag without a prompt file", () => {
		const { args } = childLaunch(input());
		assert.ok(!args.includes("--append-system-prompt"));
		assert.deepEqual(args.slice(0, 3), ["--mode", "json", "--no-session"]);
	});

	it("passes model, thinking and agent tools", () => {
		const { args } = childLaunch(input({ route: { model: "anthropic/x", thinking: "high" }, agent: { name: "a", writer: false, tools: ["read", "grep"] } }));
		assert.deepEqual(pairs(args, "--model"), ["anthropic/x"]);
		assert.deepEqual(pairs(args, "--thinking"), ["high"]);
		assert.deepEqual(pairs(args, "--tools"), ["read,grep"]);
	});

	it("adds the structured output extension and tool only for structured runs", () => {
		const plain = childLaunch(input({ agent: { name: "a", writer: false, tools: ["read"] } }));
		assert.ok(!plain.args.includes(STRUCTURED_OUTPUT_EXTENSION_PATH));
		const structured = childLaunch(input({ structured: true, agent: { name: "a", writer: false, tools: ["read"], outputSchema: "/s.json" } }));
		assert.deepEqual(pairs(structured.args, "-e"), [GUARD_EXTENSION_PATH, EVIDENCE_EXTENSION_PATH, STRUCTURED_OUTPUT_EXTENSION_PATH]);
		assert.deepEqual(pairs(structured.args, "--tools"), [`read,${STRUCTURED_OUTPUT_TOOL}`]);
	});
});

describe("childLaunch: environment", () => {
	it("carries the child contract and the parent environment", () => {
		const { env } = childLaunch(input({ agent: { name: "brigadev-explore", writer: false } }));
		assert.equal(env.PATH, "/usr/bin");
		assert.equal(env.PWD, "/work/repo");
		assert.equal(env[CHILD_ENV.AGENT], "brigadev-explore");
		assert.equal(env[CHILD_ENV.PROJECT_ROOT], "/work/repo");
		assert.equal(env[CHILD_ENV.READ_ONLY], "1");
	});

	it("a writer gets its surfaces; a stale inherited value never leaks to read-only agents", () => {
		const writer = childLaunch(input({ agent: { name: "w", writer: true }, allowedEditSurfaces: ["lib/a.ts", "tests/*.ts"] }));
		assert.equal(writer.env[CHILD_ENV.READ_ONLY], "0");
		assert.deepEqual(JSON.parse(writer.env[CHILD_ENV.ALLOWED_SURFACES]!), ["lib/a.ts", "tests/*.ts"]);
		const reader = childLaunch(input({ parentEnv: { [CHILD_ENV.ALLOWED_SURFACES]: '["x"]', [CHILD_ENV.OUTPUT_SCHEMA]: "/old.json" } }));
		assert.ok(!(CHILD_ENV.ALLOWED_SURFACES in reader.env));
		assert.ok(!(CHILD_ENV.OUTPUT_SCHEMA in reader.env));
	});

	it("sets the output schema only for structured runs", () => {
		const { env } = childLaunch(input({ structured: true, agent: { name: "s", writer: false, outputSchema: "/schemas/s.json" } }));
		assert.equal(env[CHILD_ENV.OUTPUT_SCHEMA], "/schemas/s.json");
	});

	it("never hands a child the parent's MCP server credentials (a child could call the server past the guard)", () => {
		const parentEnv = {
			PATH: "/usr/bin",
			ANTHROPIC_API_KEY: "model-key",
			T3_MCP_URL: "http://127.0.0.1:3773/mcp",
			T3_MCP_BEARER_TOKEN: "secret",
			GITHUB_MCP_TOKEN: "secret",
			MY_MCP_SERVER_API_KEY: "secret",
			mcp_auth_header: "secret",
			T3CODE_THREAD_ID: "thread",
		};
		const { env } = childLaunch(input({ parentEnv }));
		for (const name of ["T3_MCP_URL", "T3_MCP_BEARER_TOKEN", "GITHUB_MCP_TOKEN", "MY_MCP_SERVER_API_KEY", "mcp_auth_header"]) assert.ok(!(name in env), name);
		// The model's own credentials and plain host facts stay: the child needs them to run.
		assert.equal(env.ANTHROPIC_API_KEY, "model-key");
		assert.equal(env.T3CODE_THREAD_ID, "thread");
		assert.equal(parentEnv.T3_MCP_BEARER_TOKEN, "secret", "the parent keeps its own");
	});

	it("does not mutate the parent environment", () => {
		const parentEnv = { PATH: "/usr/bin" };
		childLaunch(input({ parentEnv }));
		assert.deepEqual(parentEnv, { PATH: "/usr/bin" });
	});
});

describe("childLaunch under the brigadev launcher (S7)", () => {
	const manifest: string[] = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")).pi.extensions.map((entry: string) => resolve(PACKAGE_ROOT, entry));

	it("the env var names agree between lib/launcher.mjs and CHILD_ENV (D8)", () => {
		assert.equal(CHILD_ENV.LAUNCHER_PACKAGE, LAUNCHER_PACKAGE_ENV);
	});

	for (const value of [PACKAGE_ROOT, "/stale/missing/folder"]) {
		it(`loads each manifest extension from the package's own root, guard and evidence once (flag ${value})`, () => {
			const parentEnv = { PATH: "/usr/bin", [CHILD_ENV.LAUNCHER_PACKAGE]: value };
			const { args, env } = childLaunch(input({ parentEnv }));
			const loaded = pairs(args, "-e");
			assert.deepEqual([...loaded].sort(), [...manifest].sort());
			assert.deepEqual(loaded.slice(0, 2), [GUARD_EXTENSION_PATH, EVIDENCE_EXTENSION_PATH], "guard and evidence still load first");
			assert.equal(loaded.filter((p) => p === GUARD_EXTENSION_PATH).length, 1);
			assert.equal(loaded.filter((p) => p === EVIDENCE_EXTENSION_PATH).length, 1);
			assert.ok(!loaded.includes(PACKAGE_ROOT) && !loaded.includes(value), "never the package folder or the var's value");
			assert.ok(args.includes("--no-skills"));
			assert.equal(env[CHILD_ENV.LAUNCHER_PACKAGE], value, "passed on");
		});
	}

	it("keeps the structured output extension", () => {
		const parentEnv = { [CHILD_ENV.LAUNCHER_PACKAGE]: PACKAGE_ROOT };
		const { args } = childLaunch(input({ parentEnv, structured: true, agent: { name: "s", writer: false, outputSchema: "/schemas/s.json" } }));
		const loaded = pairs(args, "-e");
		assert.equal(loaded.at(-1), STRUCTURED_OUTPUT_EXTENSION_PATH);
		assert.equal(loaded.length, manifest.length + 1);
	});

	it("without the var (or with an empty one) argv is unchanged", () => {
		for (const parentEnv of [{ PATH: "/usr/bin" }, { [CHILD_ENV.LAUNCHER_PACKAGE]: "" }]) {
			assert.deepEqual(pairs(childLaunch(input({ parentEnv })).args, "-e"), [GUARD_EXTENSION_PATH, EVIDENCE_EXTENSION_PATH]);
		}
	});
});
