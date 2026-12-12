import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { LAUNCHER_PACKAGE_ENV, PI_SUBCOMMANDS, run, type LauncherDeps, type LauncherResult } from "../lib/launcher.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface Sandbox {
	root: string;
	home: string;
	brigadevHome: string;
	cwd: string;
	packageRoot: string;
	bin: string;
	pi: string;
}

function sandbox(): Sandbox {
	const root = mkdtempSync(join(tmpdir(), "brigadev-launcher-"));
	const home = join(root, "home");
	const cwd = join(root, "work");
	const packageRoot = join(root, "pkg");
	const bin = join(root, "bin");
	for (const dir of [home, cwd, packageRoot, bin]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "brigadev" }));
	mkdirSync(join(packageRoot, "assets"));
	copyFileSync(join(REPO, "assets", "launcher-settings.json"), join(packageRoot, "assets", "launcher-settings.json"));
	const pi = join(bin, "pi");
	writeFileSync(pi, "#!/bin/sh\nexit 0\n");
	chmodSync(pi, 0o755);
	return { root, home, brigadevHome: join(home, ".brigadev"), cwd, packageRoot, bin, pi };
}

function deps(s: Sandbox, env: NodeJS.ProcessEnv = {}): LauncherDeps {
	return { env: { PATH: s.bin, ...env }, cwd: s.cwd, homedir: s.home, execPath: "/usr/bin/node", packageRoot: s.packageRoot, fs };
}

function launch(s: Sandbox, argv: string[], env?: NodeJS.ProcessEnv): Extract<LauncherResult, { kind: "spawn" }> {
	const result = run(argv, deps(s, env));
	assert.equal(result.kind, "spawn", `expected a spawn, got ${JSON.stringify(result)}`);
	return result as Extract<LauncherResult, { kind: "spawn" }>;
}

function exit(s: Sandbox, argv: string[], env?: NodeJS.ProcessEnv): Extract<LauncherResult, { kind: "exit" }> {
	const result = run(argv, deps(s, env));
	assert.equal(result.kind, "exit", `expected an exit, got ${JSON.stringify(result)}`);
	return result as Extract<LauncherResult, { kind: "exit" }>;
}

const isolatedDir = (s: Sandbox) => join(s.brigadevHome, ".launcher", "agent");
const configPath = (s: Sandbox) => join(s.brigadevHome, ".launcher", "config.json");
const writeSettings = (dir: string, packages: unknown) => {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ packages }));
};

const ASSET = readFileSync(join(REPO, "assets", "launcher-settings.json"), "utf8");
const assetPath = (s: Sandbox) => join(s.packageRoot, "assets", "launcher-settings.json");
const assertSeeded = (dir: string, label = dir) => {
	const file = join(dir, "settings.json");
	assert.equal(readFileSync(file, "utf8"), ASSET, label);
	assert.equal(statSync(file).mode & 0o777, 0o600, label);
};
const settingsFsError = (s: Sandbox, code: string): LauncherDeps => ({
	...deps(s),
	fs: {
		...fs,
		writeFileSync: ((path: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
			if (String(path).endsWith("settings.json")) throw Object.assign(new Error(code), { code, syscall: "open", path: String(path) });
			return (fs.writeFileSync as (...args: unknown[]) => void)(path, ...rest);
		}) as typeof fs.writeFileSync,
	},
});

describe("launcher: default settings for a new home (seed S1, S2)", () => {
	it("the asset turns off llama.cpp and tool-search and keeps codemode and mcp", () => {
		assert.deepEqual(JSON.parse(ASSET), { extensions: ["-builtin:llama.cpp", "-builtin:tool-search"] });
		assert.ok(!/codemode|mcp/.test(ASSET));
		assert.ok(ASSET.endsWith("}\n"));
	});

	it("seeds a fresh isolated home, a fresh --home path, a fresh saved path, and a subcommand launch", () => {
		const a = sandbox();
		launch(a, []);
		assertSeeded(isolatedDir(a), "isolated");
		const b = sandbox();
		launch(b, ["--home", join(b.root, "fresh")]);
		assertSeeded(join(b.root, "fresh"), "--home");
		const c = sandbox();
		assert.equal(exit(c, ["home", join(c.root, "saved")]).code, 0);
		launch(c, []);
		assertSeeded(join(c.root, "saved"), "saved path");
		const d = sandbox();
		launch(d, ["install", "npm:x"]);
		assertSeeded(isolatedDir(d), "subcommand");
	});

	it("seeds an existing isolated home without settings, silently", () => {
		const s = sandbox();
		mkdirSync(isolatedDir(s), { recursive: true });
		const r = launch(s, []);
		assertSeeded(isolatedDir(s));
		assert.equal(r.stderr, "");
	});

	it("leaves an existing settings.json byte-for-byte, valid, malformed, or empty", () => {
		for (const content of ['{"theme":"dark"}', "{bad", ""]) {
			const s = sandbox();
			mkdirSync(isolatedDir(s), { recursive: true });
			writeFileSync(join(isolatedDir(s), "settings.json"), content);
			launch(s, []);
			assert.equal(readFileSync(join(isolatedDir(s), "settings.json"), "utf8"), content);
		}
	});

	it("never seeds an existing --home folder, a link home, or for home and --help", () => {
		const s = sandbox();
		const existing = join(s.root, "mine");
		mkdirSync(existing);
		launch(s, ["--home", existing]);
		assert.equal(fs.existsSync(join(existing, "settings.json")), false);
		const linkDir = join(s.home, ".pi", "agent");
		mkdirSync(linkDir, { recursive: true });
		launch(s, ["--link"]);
		assert.equal(fs.existsSync(join(linkDir, "settings.json")), false);
		const t = sandbox();
		exit(t, ["home"]);
		exit(t, ["--help"]);
		assert.equal(fs.existsSync(isolatedDir(t)), false);
	});

	it("a settings.json created meanwhile (EEXIST) still launches", () => {
		const s = sandbox();
		assert.equal(run([], settingsFsError(s, "EEXIST")).kind, "spawn");
	});

	it("a settings.json created between the check and the write is kept (exclusive write)", () => {
		const s = sandbox();
		const file = join(isolatedDir(s), "settings.json");
		const racing: LauncherDeps = {
			...deps(s),
			fs: {
				...fs,
				writeFileSync: ((path: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
					if (String(path) === file) fs.writeFileSync(file, "other");
					return (fs.writeFileSync as (...args: unknown[]) => void)(path, ...rest);
				}) as typeof fs.writeFileSync,
			},
		};
		assert.equal(run([], racing).kind, "spawn");
		assert.equal(readFileSync(file, "utf8"), "other");
	});

	it("a write error keeps a home this run did not create, and a created home that is not empty", () => {
		const s = sandbox();
		mkdirSync(isolatedDir(s), { recursive: true });
		const r = run([], settingsFsError(s, "EACCES")) as Extract<LauncherResult, { kind: "exit" }>;
		assert.equal(r.code, 1);
		assert.ok(fs.existsSync(isolatedDir(s)), "existing isolated home kept");
		const t = sandbox();
		const fresh = join(t.root, "fresh");
		const partial: LauncherDeps = {
			...deps(t),
			fs: {
				...fs,
				writeFileSync: ((path: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
					if (String(path) === join(fresh, "settings.json")) {
						fs.writeFileSync(path, "{");
						throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC", syscall: "write", path: String(path) });
					}
					return (fs.writeFileSync as (...args: unknown[]) => void)(path, ...rest);
				}) as typeof fs.writeFileSync,
			},
		};
		const p = run(["--home", fresh], partial) as Extract<LauncherResult, { kind: "exit" }>;
		assert.equal(p.code, 1);
		assert.ok(p.stderr.includes("ENOSPC") && p.stderr.includes(join(fresh, "settings.json")), p.stderr);
		assert.ok(fs.existsSync(join(fresh, "settings.json")), "partial file kept under D6");
	});

	it("another write error exits 1 naming settings.json and removes the home created in this run", () => {
		const s = sandbox();
		const fresh = join(s.root, "fresh");
		const r = run(["--home", fresh], settingsFsError(s, "EACCES"));
		assert.equal(r.kind, "exit");
		const e = r as Extract<LauncherResult, { kind: "exit" }>;
		assert.equal(e.code, 1);
		assert.ok(e.stderr.includes(join(fresh, "settings.json")), e.stderr);
		assert.equal(fs.existsSync(fresh), false);
	});

	it("a missing or invalid asset exits 1 naming it, before creating the home", () => {
		for (const content of [undefined, "[]", "{bad"]) {
			const s = sandbox();
			if (content === undefined) fs.rmSync(assetPath(s));
			else writeFileSync(assetPath(s), content);
			const r = exit(s, []);
			assert.equal(r.code, 1, String(content));
			assert.match(r.stderr, /^brigadev: /);
			assert.ok(r.stderr.includes(assetPath(s)), r.stderr);
			assert.equal(fs.existsSync(isolatedDir(s)), false, String(content));
			copyFileSync(join(REPO, "assets", "launcher-settings.json"), assetPath(s));
			assert.match(launch(s, []).stderr, /created a new home/, "the hint appears once the asset is fixed");
		}
	});

	it("a missing asset does not block --link or a home that already has settings", () => {
		const s = sandbox();
		fs.rmSync(assetPath(s));
		launch(s, ["--link"]);
		mkdirSync(isolatedDir(s), { recursive: true });
		writeFileSync(join(isolatedDir(s), "settings.json"), "{}");
		launch(s, []);
	});
});

describe("launcher: injection (S1)", () => {
	it("starts Pi with -e <packageRoot> and the args, and flags the injection in the env", () => {
		const s = sandbox();
		const r = launch(s, ["-p", "hello"]);
		assert.equal(r.command, s.pi);
		assert.deepEqual(r.args, ["-e", s.packageRoot, "-p", "hello"]);
		assert.equal(r.env[LAUNCHER_PACKAGE_ENV], s.packageRoot);
		assert.equal(r.env.PI_CODING_AGENT_DIR, isolatedDir(s));
	});


	it("removes an inherited injection flag when it does not inject", () => {
		const s = sandbox();
		const r = launch(s, ["install", "npm:x"], { [LAUNCHER_PACKAGE_ENV]: "/stale" });
		assert.equal(r.env[LAUNCHER_PACKAGE_ENV], undefined);
		assert.ok(!r.args.includes("-e"));
	});

	for (const file of ["lib/launcher.mjs", "bin/brigadev.mjs"]) {
		it(`${file} imports only node: modules and .mjs files`, () => {
			const text = readFileSync(join(REPO, file), "utf8");
			const specifiers = [...text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1]);
			assert.ok(specifiers.length > 0);
			for (const spec of specifiers) assert.ok(spec.startsWith("node:") || spec.endsWith(".mjs"), `bad import ${spec}`);
		});
	}

	it("the bin starts with a node shebang and package.json declares and ships it", () => {
		assert.equal(readFileSync(join(REPO, "bin", "brigadev.mjs"), "utf8").split("\n")[0], "#!/usr/bin/env node");
		const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
		assert.equal(pkg.bin?.brigadev, "bin/brigadev.mjs");
		assert.ok(pkg.files.includes("bin/"));
	});
});

describe("launcher: home selection (S2)", () => {
	it("defaults to the isolated home under BRIGADEV_HOME's .launcher folder, overriding PI_CODING_AGENT_DIR", () => {
		const s = sandbox();
		const relocated = join(s.root, "relocated");
		const r = launch(s, [], { BRIGADEV_HOME: ` ${relocated} `, PI_CODING_AGENT_DIR: "/exported" });
		assert.equal(r.env.PI_CODING_AGENT_DIR, join(relocated, ".launcher", "agent"));
	});

	it("--link uses an exported PI_CODING_AGENT_DIR, else ~/.pi/agent", () => {
		const s = sandbox();
		assert.equal(launch(s, ["--link"], { PI_CODING_AGENT_DIR: join(s.root, "exported") }).env.PI_CODING_AGENT_DIR, join(s.root, "exported"));
		assert.equal(launch(s, ["--link"]).env.PI_CODING_AGENT_DIR, join(s.home, ".pi", "agent"));
	});

	it("--home <path>, --home=<path>, and ~ expansion give absolute paths", () => {
		const s = sandbox();
		assert.equal(launch(s, ["--home", "rel"]).env.PI_CODING_AGENT_DIR, join(s.cwd, "rel"));
		assert.equal(launch(s, ["--home=rel2"]).env.PI_CODING_AGENT_DIR, join(s.cwd, "rel2"));
		assert.equal(launch(s, ["--home", "~/h"]).env.PI_CODING_AGENT_DIR, join(s.home, "h"));
	});

	it("rejects two home flags, a missing --home value, and a dash value", () => {
		const s = sandbox();
		for (const argv of [["--link", "--isolated"], ["--link", "--home", "x"], ["--home"], ["--home", "-p"]]) {
			assert.equal(exit(s, argv).code, 2, argv.join(" "));
		}
	});

	it("flag beats config beats default", () => {
		const s = sandbox();
		assert.equal(exit(s, ["home", "link"]).code, 0);
		assert.equal(launch(s, []).env.PI_CODING_AGENT_DIR, join(s.home, ".pi", "agent"));
		assert.equal(launch(s, ["--isolated"]).env.PI_CODING_AGENT_DIR, isolatedDir(s));
	});

	it("home saves link, isolated, and paths (relative saved absolute, ./link as a path, ~ expanded) and prints the active home", () => {
		const s = sandbox();
		exit(s, ["home", "rel"]);
		assert.deepEqual(JSON.parse(readFileSync(configPath(s), "utf8")), { home: join(s.cwd, "rel") });
		exit(s, ["home", "./link"]);
		assert.equal(JSON.parse(readFileSync(configPath(s), "utf8")).home, join(s.cwd, "link"));
		exit(s, ["home", "~/saved"]);
		assert.equal(JSON.parse(readFileSync(configPath(s), "utf8")).home, join(s.home, "saved"));
		const shown = exit(s, ["home"]);
		assert.equal(shown.code, 0);
		assert.match(shown.stdout, new RegExp(`^path ${join(s.home, "saved")}`));
		exit(s, ["home", "isolated"]);
		assert.match(exit(s, ["home"]).stdout, /^isolated /);
	});

	it("home keeps unknown config keys", () => {
		const s = sandbox();
		mkdirSync(dirname(configPath(s)), { recursive: true });
		writeFileSync(configPath(s), JSON.stringify({ other: 1 }));
		exit(s, ["home", "link"]);
		assert.deepEqual(JSON.parse(readFileSync(configPath(s), "utf8")), { other: 1, home: "link" });
	});

	it("a home or config folder that cannot be created exits 1 naming the path, without a stack trace", () => {
		const s = sandbox();
		const blocker = join(s.root, "file");
		writeFileSync(blocker, "");
		const launched = exit(s, ["--home", join(blocker, "agent")]);
		assert.equal(launched.code, 1);
		assert.match(launched.stderr, /^brigadev: /);
		assert.ok(launched.stderr.includes(join(blocker, "agent")));
		const saved = exit(s, ["home", "link"], { BRIGADEV_HOME: blocker });
		assert.equal(saved.code, 1);
		assert.match(saved.stderr, /^brigadev: /);
		assert.ok(saved.stderr.includes(blocker));
	});

	it("a failed config save leaves no temp file behind", () => {
		const s = sandbox();
		const failingRename = () => {
			throw Object.assign(new Error("rename failed"), { syscall: "rename", code: "EXDEV", path: configPath(s) });
		};
		const r = run(["home", "link"], { ...deps(s), fs: { ...fs, renameSync: failingRename } });
		assert.equal(r.kind, "exit");
		assert.equal((r as Extract<LauncherResult, { kind: "exit" }>).code, 1);
		assert.deepEqual(fs.readdirSync(dirname(configPath(s))), []);
	});

	it("home usage errors: a launcher flag before it, two arguments, a dash argument, an empty argument", () => {
		const s = sandbox();
		for (const argv of [["--link", "home"], ["home", "a", "b"], ["home", "--link"], ["home", "--home=x"], ["home", ""]]) {
			assert.equal(exit(s, argv).code, 2, argv.join(" "));
		}
	});

	it("a malformed config.json or a non-string home exits 1 naming the file", () => {
		const s = sandbox();
		mkdirSync(dirname(configPath(s)), { recursive: true });
		for (const body of ["{not json", JSON.stringify({ home: 3 }), "[]"]) {
			writeFileSync(configPath(s), body);
			const r = exit(s, []);
			assert.equal(r.code, 1);
			assert.ok(r.stderr.includes(configPath(s)));
		}
	});

	it("launcher flags are leading only; -- is forwarded after -e", () => {
		const s = sandbox();
		assert.deepEqual(launch(s, ["fix", "--link"]).args, ["-e", s.packageRoot, "fix", "--link"]);
		assert.equal(launch(s, ["fix", "--link"]).env.PI_CODING_AGENT_DIR, isolatedDir(s));
		assert.deepEqual(launch(s, ["--", "--agent-dir", "x"]).args, ["-e", s.packageRoot, "--", "--agent-dir", "x"]);
		assert.deepEqual(launch(s, ["--", "home"]).args, ["-e", s.packageRoot, "--", "home"]);
		assert.deepEqual(launch(s, ["--", "install"]).args, ["-e", s.packageRoot, "--", "install"]);
	});

	it("--agent-dir before -- is a usage error that names --home and the resume form", () => {
		const s = sandbox();
		for (const argv of [["--agent-dir", "x"], ["-p", "hi", "--agent-dir=x"]]) {
			const r = exit(s, argv);
			assert.equal(r.code, 2);
			assert.match(r.stderr, /--home/);
			assert.match(r.stderr, /--session/);
		}
	});
});

describe("launcher: Pi resolution (S3)", () => {
	const adjacent = (dir: string, meta: object = { name: "@earendil-works/pi-coding-agent", bin: { pi: "dist/bundle/cli.js" } }) => {
		mkdirSync(join(dir, "dist", "bundle"), { recursive: true });
		writeFileSync(join(dir, "package.json"), JSON.stringify(meta));
		writeFileSync(join(dir, "dist", "bundle", "cli.js"), "");
	};

	it("BRIGADEV_PI wins; a missing or non-executable one exits 1 naming it", () => {
		const s = sandbox();
		const custom = join(s.root, "custom-pi");
		writeFileSync(custom, "#!/bin/sh\n");
		chmodSync(custom, 0o755);
		assert.equal(launch(s, [], { BRIGADEV_PI: custom }).command, custom);
		chmodSync(custom, 0o644);
		for (const value of [custom, join(s.root, "missing")]) {
			const r = exit(s, [], { BRIGADEV_PI: value });
			assert.equal(r.code, 1);
			assert.ok(r.stderr.includes(value));
		}
	});

	it("pi on PATH comes before the adjacent package", () => {
		const s = sandbox();
		adjacent(join(s.packageRoot, "node_modules", "@earendil-works", "pi-coding-agent"));
		assert.equal(launch(s, []).command, s.pi);
	});

	it("falls back to the nested, then the sibling adjacent package, run with node", () => {
		const s = sandbox();
		const nested = join(s.packageRoot, "node_modules", "@earendil-works", "pi-coding-agent");
		const sibling = join(s.packageRoot, "..", "@earendil-works", "pi-coding-agent");
		adjacent(sibling);
		const viaSibling = launch(s, ["-p", "x"], { PATH: "" });
		assert.equal(viaSibling.command, "/usr/bin/node");
		assert.deepEqual(viaSibling.args.slice(0, 1), [join(sibling, "dist", "bundle", "cli.js")]);
		adjacent(nested);
		const viaNested = launch(s, [], { PATH: "" });
		assert.deepEqual(viaNested.args, [join(nested, "dist", "bundle", "cli.js"), "-e", s.packageRoot]);
	});

	it("rejects an adjacent package with the wrong name or bin", () => {
		const s = sandbox();
		const nested = join(s.packageRoot, "node_modules", "@earendil-works", "pi-coding-agent");
		for (const meta of [{ name: "other", bin: { pi: "dist/bundle/cli.js" } }, { name: "@earendil-works/pi-coding-agent", bin: { pi: "cli.js" } }]) {
			adjacent(nested, meta);
			assert.equal(exit(s, [], { PATH: "" }).code, 1);
		}
	});

	it("names all three sources when no Pi is found", () => {
		const s = sandbox();
		const r = exit(s, [], { PATH: "" });
		assert.equal(r.code, 1);
		for (const word of ["BRIGADEV_PI", "PATH", "@earendil-works/pi-coding-agent"]) assert.ok(r.stderr.includes(word), word);
	});
});

describe("launcher: first launch (S4)", () => {
	it("creates a missing isolated home with mode 0700 and prints one hint naming --link and /login", () => {
		const s = sandbox();
		const r = launch(s, []);
		assert.equal(statSync(isolatedDir(s)).mode & 0o777, 0o700);
		assert.match(r.stderr, /--link/);
		assert.match(r.stderr, /\/login/);
		assert.equal(launch(s, []).stderr, "", "no hint once the home exists");
	});

	it("creates a missing config-saved path home", () => {
		const s = sandbox();
		exit(s, ["home", "saved"]);
		launch(s, []);
		assert.equal(statSync(join(s.cwd, "saved")).mode & 0o777, 0o700);
	});

	it("never creates or writes a link home", () => {
		const s = sandbox();
		const r = launch(s, ["--link"]);
		assert.equal(fs.existsSync(join(s.home, ".pi")), false);
		assert.equal(r.stderr, "");
	});
});

describe("launcher: passthrough and declarations (S5)", () => {
	it("passes Pi subcommands without -e but with the home, also after --link", () => {
		const s = sandbox();
		assert.deepEqual([...PI_SUBCOMMANDS], ["install", "remove", "uninstall", "update", "list", "config", "auth", "mcp"]);
		for (const sub of PI_SUBCOMMANDS) {
			assert.deepEqual(launch(s, [sub, "x"]).args, [sub, "x"]);
			const linked = launch(s, ["--link", sub]);
			assert.deepEqual(linked.args, [sub]);
			assert.equal(linked.env.PI_CODING_AGENT_DIR, join(s.home, ".pi", "agent"));
		}
	});

	// The current names (`brigadev`, webbegg/brigadev) and the pre-rename ones, which existing settings still declare.
	const forms = (s: Sandbox): Array<[string, unknown]> => [
		["npm", "npm:brigadev"],
		["npm with version", "npm:brigadev@0.33.0"],
		["git", "git:github.com/webbegg/brigadev"],
		["git with ref", "git:github.com/webbegg/brigadev@v0.33.0"],
		["https", "https://github.com/webbegg/brigadev"],
		["http", "http://example.com/x/brigadev.git"],
		["ssh", "ssh://git@github.com/webbegg/brigadev"],
		["scp-style ssh", "git:git@github.com:webbegg/brigadev.git"],
		["https tree", "https://github.com/webbegg/brigadev/tree/main"],
		["mixed case", "https://github.com/webbegg/Brigadev"],
		["npm tag", "npm:brigadev@latest"],
		["object", { source: "npm:brigadev" }],
		["local path", s.packageRoot],
		["old npm", "npm:brigadev-harness"],
		["old npm with version", "npm:brigadev-harness@0.31.0"],
		["old git", "git:github.com/webbegg/brigadev-pi-harness"],
		["old https", "https://github.com/webbegg/brigadev-pi-harness"],
		["old http", "http://example.com/x/brigadev-pi-harness.git"],
		["old ssh", "ssh://git@github.com/webbegg/brigadev-pi-harness"],
		["old local path", s.packageRoot],
	];

	it("adds no -e when the home or the project declares brigadev, in every form and both entry shapes", () => {
		for (const where of ["home", "project"] as const) {
			for (const [name, entry] of forms(sandbox())) {
				for (const shape of ["string", "object"] as const) {
					const s = sandbox();
					if (name === "old local path") writeFileSync(join(s.packageRoot, "package.json"), JSON.stringify({ name: "brigadev-harness" }));
					const source = name.endsWith("local path") ? s.packageRoot : typeof entry === "string" ? entry : (entry as { source: string }).source;
					const value = shape === "string" ? source : { source, extensions: [] };
					writeSettings(where === "home" ? join(s.home, ".pi", "agent") : join(s.cwd, ".pi"), ["npm:other", value]);
					const r = launch(s, ["--link"]);
					const label = `${where} ${name} ${shape}`;
					assert.ok(!r.args.includes("-e"), label);
					assert.equal(r.env[LAUNCHER_PACKAGE_ENV], undefined, label);
				}
			}
		}
	});

	it("the package is named brigadev, the name the sandbox's local path form checks", () => {
		assert.equal(JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).name, "brigadev");
	});

	it("matches only the repository segment: an owner, ssh user, or ref named brigadev is another package", () => {
		for (const source of [
			"git:github.com/brigadev/something",
			"https://github.com/brigadev/skills",
			"ssh://brigadev@example.com/team/tools",
			"git:github.com/x/tools@feat/brigadev",
			"git:github.com/x/tools#brigadev",
			"git:github.com/brigadev-pi-harness/other",
			"git:brigadev",
		]) {
			const s = sandbox();
			writeSettings(join(s.home, ".pi", "agent"), [source]);
			assert.ok(launch(s, ["--link"]).args.includes("-e"), source);
		}
	});

	it("resolves a project local path against <cwd>/.pi", () => {
		const s = sandbox();
		writeSettings(join(s.cwd, ".pi"), ["../../pkg"]);
		assert.ok(!launch(s, ["--link"]).args.includes("-e"));
		writeSettings(join(s.cwd, ".pi"), ["../pkg"]);
		assert.ok(launch(s, ["--link"]).args.includes("-e"), "resolved against .pi, not cwd");
	});

	it("resolves a local path against the settings file's folder", () => {
		const s = sandbox();
		const agent = join(s.home, ".pi", "agent");
		mkdirSync(agent, { recursive: true });
		writeSettings(agent, [{ source: "../../../pkg" }]);
		assert.ok(!launch(s, ["--link"]).args.includes("-e"));
	});

	it("adds no -e for a project declaration, with one stderr line about trust, unless -na or --no-approve", () => {
		const s = sandbox();
		writeSettings(join(s.cwd, ".pi"), ["npm:brigadev"]);
		launch(s, []); // create the home first so its hint does not mix in
		const r = launch(s, []);
		assert.ok(!r.args.includes("-e"));
		assert.equal(r.stderr.trim().split("\n").length, 1);
		assert.match(r.stderr, /trust/);
		for (const flag of ["-na", "--no-approve"]) assert.deepEqual(launch(s, [flag]).args, ["-e", s.packageRoot, flag]);
	});

	it("ignores unrelated packages and missing, malformed, or non-array settings", () => {
		const s = sandbox();
		const agent = join(s.home, ".pi", "agent");
		mkdirSync(agent, { recursive: true });
		for (const body of ["{bad", JSON.stringify({ packages: "npm:brigadev-harness" }), JSON.stringify({}), JSON.stringify({ packages: ["npm:brigadev-harness-extra", "git:github.com/x/brigadev-pi-harness-fork", "npm:brigadev-extra", "git:github.com/x/brigadev-fork", "npm:@scope/brigadev", 3] })]) {
			writeFileSync(join(agent, "settings.json"), body);
			assert.deepEqual(launch(s, ["--link"]).args, ["-e", s.packageRoot], body);
		}
	});

	it("--help and -h print the launcher usage and point to pi --help", () => {
		const s = sandbox();
		for (const flag of ["--help", "-h"]) {
			const r = exit(s, [flag]);
			assert.equal(r.code, 0);
			assert.match(r.stdout, /brigadev home/);
			assert.match(r.stdout, /pi --help/);
		}
	});
});
