import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { discoverAgents } from "../lib/agents.ts";
import { evalChildEnv, evaluate, loadCases, parseCase, parseEvalArgs, parseFlatFrontmatter, selectPath } from "../lib/evals.ts";
import { PACKAGE_AGENTS_DIR, PACKAGE_ROOT } from "../lib/runtime.ts";

const valid = { task: "Review the patch", expect: [{ path: "$.findings", minItems: 1 }] };

describe("parseCase", () => {
	it("accepts a minimal case and every optional field", () => {
		assert.deepEqual(parseCase(valid), { ok: true, spec: valid });
		const full = { ...valid, reason: "eval", fixture: "fixture", allowedEditSurfaces: ["tests/**"], expect: [{ path: "$.a", equals: 1 }, { path: "$.b[*].c", matches: "^x" }, { path: "$.d", exists: true }, { file: "a.txt", exists: true }, { file: "$.testPath", contains: "it(" }] };
		assert.equal(parseCase(full).ok, true);
	});

	it("names every problem with its field", () => {
		const result = parseCase({ task: "", reason: 3, fixture: "../up", allowedEditSurfaces: "x", expect: [{ path: "findings", exists: true }, { path: "$.a", equals: 1, exists: true }, { path: "$.a", matches: "(" }, { path: "$.a", minItems: -1 }, { path: "$.a", exists: false }, { file: "/etc/passwd", exists: true }, { file: "a", contains: 1 }, {}], extra: 1 });
		assert.equal(result.ok, false);
		assert.deepEqual(!result.ok && result.errors, [
			"unknown field: extra",
			"task: required, a non-empty string",
			"reason: must be a string",
			"fixture: must be a relative directory inside the case",
			"allowedEditSurfaces: must be an array of strings",
			"expect[0].path: invalid path findings (use $, .name, [n], [*])",
			"expect[1]: a path assertion needs exactly one of equals, matches, minItems, exists",
			"expect[2].matches: invalid regex (",
			"expect[3].minItems: must be a non-negative integer",
			"expect[4].exists: must be true",
			"expect[5].file: must be a relative path inside the fixture, or a $ path of the result",
			"expect[6].contains: must be a string",
			"expect[7]: needs path or file",
		]);
	});

	it("needs a non-empty expect list and an object", () => {
		assert.deepEqual(parseCase({ task: "t", expect: [] }), { ok: false, errors: ["expect: required, a non-empty array of assertions"] });
		assert.deepEqual(parseCase([]), { ok: false, errors: ["case.json must be a JSON object"] });
	});
});

describe("selectPath", () => {
	const value = { findings: [{ severity: "WARNING" }, { severity: "BLOCKER" }], probe: { fails: true } };

	it("walks names, indexes, and wildcards", () => {
		assert.deepEqual(selectPath(value, "$"), [value]);
		assert.deepEqual(selectPath(value, "$.probe.fails"), [true]);
		assert.deepEqual(selectPath(value, "$.findings[1].severity"), ["BLOCKER"]);
		assert.deepEqual(selectPath(value, "$.findings[*].severity"), ["WARNING", "BLOCKER"]);
		assert.deepEqual(selectPath(value, "$.findings[5].severity"), []);
		assert.deepEqual(selectPath(value, "$.missing.deeper"), []);
	});

	it("sees only the result's own keys, never inherited ones", () => {
		for (const path of ["$.constructor", "$.toString", "$.__proto__", "$.probe.hasOwnProperty"]) assert.deepEqual(selectPath(value, path), [], path);
	});
});

describe("evaluate", () => {
	let dir: string;
	before(() => {
		dir = mkdtempSync(join(tmpdir(), "brigadev-evals-"));
		mkdirSync(join(dir, "tests"));
		writeFileSync(join(dir, "tests", "slug.test.js"), "it('keeps dashes')");
	});
	after(() => rmSync(dir, { recursive: true, force: true }));

	const result = { reproduced: true, testPath: "tests/slug.test.js", findings: [{ severity: "WARNING" }, { severity: "CRITICAL" }], specs: [], escape: "../outside" };
	const one = (assertion: Record<string, unknown>, value: unknown = result) => evaluate([assertion as never], value, dir)[0];
	const none = (assertion: Record<string, unknown>) => evaluate([assertion as never], undefined, dir)[0];

	it("passes and fails each path assertion with its reason", () => {
		assert.deepEqual(one({ path: "$.reproduced", equals: true }), { assertion: { path: "$.reproduced", equals: true }, pass: true, reason: "$.reproduced equals true" });
		assert.equal(one({ path: "$.reproduced", equals: false }).reason, "$.reproduced is true, expected false");
		assert.equal(one({ path: "$.findings[*].severity", matches: "^(BLOCKER|CRITICAL)$" }).pass, true);
		assert.equal(one({ path: "$.findings[0].severity", matches: "^(BLOCKER|CRITICAL)$" }).reason, '$.findings[0].severity is "WARNING", expected to match /^(BLOCKER|CRITICAL)$/');
		assert.equal(one({ path: "$.findings", minItems: 2 }).pass, true);
		assert.equal(one({ path: "$.specs", minItems: 1 }).reason, "$.specs has 0 items, expected at least 1");
		assert.equal(one({ path: "$.reproduced", minItems: 1 }).reason, "$.reproduced is not an array");
		assert.equal(one({ path: "$.testPath", exists: true }).pass, true);
		assert.equal(one({ path: "$.unblock", exists: true }).reason, "$.unblock: not found");
	});

	it("fails every path assertion when there is no structured result", () => {
		assert.deepEqual(none({ path: "$.reproduced", exists: true }), { assertion: { path: "$.reproduced", exists: true }, pass: false, reason: "no structured result" });
	});

	it("checks files in the run's directory, by literal path or a $ path of the result", () => {
		assert.equal(one({ file: "tests/slug.test.js", exists: true }).pass, true);
		assert.equal(one({ file: "$.testPath", contains: "keeps dashes" }).pass, true);
		assert.equal(one({ file: "$.testPath", contains: "nope" }).reason, 'tests/slug.test.js does not contain "nope"');
		assert.equal(one({ file: "missing.txt", exists: true }).reason, "missing.txt: not found");
		assert.equal(one({ file: "$.unblock", exists: true }).reason, "$.unblock: not a single string");
		assert.equal(one({ file: "$.escape", exists: true }).reason, "../outside: outside the run's directory");
	});
});

describe("loadCases", () => {
	let root: string;
	before(() => {
		root = mkdtempSync(join(tmpdir(), "brigadev-evals-load-"));
		const write = (rel: string, text: string) => {
			mkdirSync(join(root, rel, ".."), { recursive: true });
			writeFileSync(join(root, rel), text);
		};
		write("review-4r/bug/case.json", JSON.stringify({ ...valid, fixture: "fixture" }));
		mkdirSync(join(root, "review-4r", "bug", "fixture"));
		write("review-4r/broken/case.json", "{ not json");
		write("review-4r/no-fixture/case.json", JSON.stringify({ ...valid, fixture: "fixture" }));
		mkdirSync(join(root, "review-4r", "empty"));
		write("brigadev-analyze/probe/case.json", JSON.stringify(valid));
	});
	after(() => rmSync(root, { recursive: true, force: true }));

	it("loads every case, sorted, with the fixture resolved, and reports the bad ones", () => {
		const { cases, errors } = loadCases(root);
		assert.deepEqual(
			cases.map((c) => [c.agent, c.name, c.fixture]),
			[
				["brigadev-analyze", "probe", undefined],
				["review-4r", "bug", join(root, "review-4r", "bug", "fixture")],
			],
		);
		assert.equal(errors.length, 3);
		assert.match(errors[0], /^review-4r\/broken: case\.json is not valid JSON/);
		assert.equal(errors[1], "review-4r/empty: missing case.json");
		assert.equal(errors[2], "review-4r/no-fixture: fixture: no such directory fixture");
	});

	it("refuses a fixture that is the case folder itself, a symlink, or outside the case", () => {
		const dir = mkdtempSync(join(tmpdir(), "brigadev-evals-fixture-"));
		try {
			const outside = join(dir, "outside");
			mkdirSync(outside);
			const kase = (name: string, fixture: string) => {
				mkdirSync(join(dir, "evals", "review-4r", name), { recursive: true });
				writeFileSync(join(dir, "evals", "review-4r", name, "case.json"), JSON.stringify({ ...valid, fixture }));
			};
			kase("dot", ".");
			kase("up", "../dot");
			kase("link", "fixture");
			symlinkSync(outside, join(dir, "evals", "review-4r", "link", "fixture"));
			// A symlinked parent folder: the path reads as inside the case, but leads outside it.
			mkdirSync(join(outside, "sub"));
			kase("parent", "link/sub");
			symlinkSync(outside, join(dir, "evals", "review-4r", "parent", "link"));
			// A link inside the fixture would be copied as a link the agent could follow out of its temp folder.
			kase("inner", "fixture");
			mkdirSync(join(dir, "evals", "review-4r", "inner", "fixture", "src"), { recursive: true });
			symlinkSync("/etc", join(dir, "evals", "review-4r", "inner", "fixture", "src", "etc"));
			const { cases, errors } = loadCases(join(dir, "evals"));
			assert.deepEqual(cases, []);
			assert.deepEqual(errors, [
				"review-4r/dot: fixture: must be a folder inside the case folder",
				`review-4r/inner: fixture: must not contain a symlink (${join("src", "etc")})`,
				"review-4r/link: fixture: must not be a symlink",
				"review-4r/parent: fixture: must be a folder inside the case folder",
				"review-4r/up: fixture: must be a relative directory inside the case",
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps one agent's cases, and reports a missing folder", () => {
		assert.deepEqual(loadCases(root, "brigadev-analyze").cases.map((c) => c.name), ["probe"]);
		assert.deepEqual(loadCases(join(root, "nope")), { cases: [], errors: [`no evals folder at ${join(root, "nope")}`] });
	});
});

describe("the shipped eval cases", () => {
	it("are valid and target package agents with an output schema", () => {
		const { cases, errors } = loadCases(join(PACKAGE_ROOT, "evals"));
		assert.deepEqual(errors, []);
		const agents = discoverAgents({ packageAgentsDir: PACKAGE_AGENTS_DIR, userAgentsDir: "", cwd: PACKAGE_ROOT, includeProject: false, parse: parseFlatFrontmatter });
		assert.deepEqual([...new Set(cases.map((c) => c.agent))], ["brigadev-analyze", "brigadev-reproduce", "review-4r"]);
		for (const c of cases) assert.ok(agents.find((a) => a.name === c.agent)?.outputSchema, `${c.agent} has an output schema`);
	});
});

describe("parseEvalArgs", () => {
	it("takes an optional agent and --model, and names anything else", () => {
		assert.deepEqual(parseEvalArgs([]), { ok: true, args: {} });
		assert.deepEqual(parseEvalArgs(["review-4r", "--model", "anthropic/claude-haiku-5-5"]), { ok: true, args: { agent: "review-4r", model: "anthropic/claude-haiku-5-5" } });
		assert.deepEqual(parseEvalArgs(["--model=a/b"]), { ok: true, args: { model: "a/b" } });
		assert.deepEqual(parseEvalArgs(["--model"]), { ok: false, error: "--model needs provider/id" });
		assert.deepEqual(parseEvalArgs(["a", "b"]), { ok: false, error: "unexpected argument b" });
		assert.deepEqual(parseEvalArgs(["--fast"]), { ok: false, error: "unknown option --fast" });
	});

	it("--pass-env names more variables for the child, repeatable or comma-separated; a bad name is refused", () => {
		assert.deepEqual(parseEvalArgs(["--pass-env", "AWS_PROFILE,AWS_REGION", "--pass-env=GOOGLE_CLOUD_PROJECT"]), { ok: true, args: { passEnv: ["AWS_PROFILE", "AWS_REGION", "GOOGLE_CLOUD_PROJECT"] } });
		assert.deepEqual(parseEvalArgs(["--pass-env"]), { ok: false, error: "--pass-env needs NAME[,NAME...]" });
		assert.deepEqual(parseEvalArgs(["--pass-env", "A=B"]), { ok: false, error: "--pass-env: not a variable name: A=B" });
	});
});

// #83: an eval runs a task from a case file, so its child gets only what it needs to run a model, not the parent's credentials.
describe("evalChildEnv", () => {
	const parent = {
		PATH: "/usr/bin",
		HOME: "/home/u",
		USER: "u",
		TMPDIR: "/tmp/x",
		LANG: "en_US.UTF-8",
		LC_ALL: "en_US.UTF-8",
		TERM: "xterm",
		HTTPS_PROXY: "http://proxy:8080",
		no_proxy: "localhost",
		NODE_EXTRA_CA_CERTS: "/ca.pem",
		XDG_CONFIG_HOME: "/home/u/.config",
		PI_CODING_AGENT_DIR: "/home/u/.pi/agent",
		BRIGADEV_PI: "/bin/pi",
		ANTHROPIC_API_KEY: "sk-ant",
		OPENAI_API_KEY: "sk-oai",
		OPENROUTER_API_KEY: "sk-or",
		GH_TOKEN: "ghp_x",
		GITHUB_TOKEN: "ghs_x",
		AWS_ACCESS_KEY_ID: "AKIA",
		AWS_SECRET_ACCESS_KEY: "secret",
		AWS_PROFILE: "dev",
		NPM_TOKEN: "npm_x",
		STRIPE_API_KEY: "sk_live",
		SSH_AUTH_SOCK: "/tmp/agent.sock",
		SOME_MCP_TOKEN: "mcp",
	};

	it("keeps the system, locale, proxy, Pi, brigadev, and model-provider variables, and nothing else", () => {
		assert.deepEqual(Object.keys(evalChildEnv(parent)).sort(), [
			"ANTHROPIC_API_KEY", "BRIGADEV_PI", "HOME", "HTTPS_PROXY", "LANG", "LC_ALL", "NODE_EXTRA_CA_CERTS", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "PATH", "PI_CODING_AGENT_DIR", "TERM", "TMPDIR", "USER", "XDG_CONFIG_HOME", "no_proxy",
		].sort());
		assert.equal(evalChildEnv(parent).ANTHROPIC_API_KEY, "sk-ant");
	});

	it("--pass-env adds named variables, but never an MCP one; a name the parent lacks is skipped", () => {
		const env = evalChildEnv(parent, ["AWS_PROFILE", "SOME_MCP_TOKEN", "MISSING"]);
		assert.equal(env.AWS_PROFILE, "dev");
		assert.equal("SOME_MCP_TOKEN" in env, false);
		assert.equal("MISSING" in env, false);
		assert.equal("AWS_SECRET_ACCESS_KEY" in env, false);
	});

	it("on Windows matches names case-insensitively and keeps them as stored (Path, windir); elsewhere case matters", () => {
		const windows = { Path: "C:\\bin", windir: "C:\\Windows", SystemRoot: "C:\\Windows", Anthropic_Api_Key: "sk", aws_profile: "dev", GH_TOKEN: "ghp" };
		assert.deepEqual(evalChildEnv(windows, ["AWS_PROFILE"], "win32"), { Path: "C:\\bin", windir: "C:\\Windows", SystemRoot: "C:\\Windows", Anthropic_Api_Key: "sk", aws_profile: "dev" });
		assert.deepEqual(evalChildEnv({ Path: "/x", windir: "/w" }, [], "linux"), {});
	});

	it("scripts/eval.ts builds the child's environment from evalChildEnv, not process.env", () => {
		const script = readFileSync(join(PACKAGE_ROOT, "scripts", "eval.ts"), "utf8");
		assert.match(script, /env: \{ \.\.\.evalChildEnv\(process\.env, passEnv\), BRIGADEV_HOME:/);
		assert.doesNotMatch(script, /\.\.\.process\.env\b/);
	});
});

describe("parseFlatFrontmatter", () => {
	it("reads flat key: value lines with booleans and quotes, and the body", () => {
		assert.deepEqual(parseFlatFrontmatter('---\nname: review-4r\ndescription: "a: b"\nwriter: true\n---\n\nBody'), { frontmatter: { name: "review-4r", description: "a: b", writer: true }, body: "\nBody" });
		assert.deepEqual(parseFlatFrontmatter("no frontmatter"), { frontmatter: {}, body: "no frontmatter" });
	});
});
