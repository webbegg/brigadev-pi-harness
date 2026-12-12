// The standalone `brigadev` command: opens Pi with this package loaded through `-e <packageRoot>`, in its own Pi home by
// default (`~/.brigadev/.launcher/agent`), `--link` for the user's pi home, or `--home <path>`. Plain JavaScript on purpose:
// a global install puts this file under node_modules, where Node refuses to strip TypeScript types, so it imports only
// `node:` modules and other `.mjs` files. Pure: the process, environment, and filesystem come in as `deps`; bin/brigadev.mjs
// does the spawning. Types: lib/launcher.d.mts.

import { constants } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Set in Pi's env only when the launcher injected `-e`; subagent children read it as a flag (lib/child-launch.ts). */
export const LAUNCHER_PACKAGE_ENV = "BRIGADEV_LAUNCHER_PACKAGE";

/** Pi 1.9.1 subcommands: Pi recognizes them only as its first argument, so they get no `-e`. */
export const PI_SUBCOMMANDS = Object.freeze(["install", "remove", "uninstall", "update", "list", "config", "auth", "mcp"]);

/** The package and repository names, current first; the pre-0.33 ones stay, because existing settings still declare them. */
const PACKAGE_NAMES = Object.freeze(["brigadev", "brigadev-harness"]);
const REPO_NAMES = Object.freeze(["brigadev", "brigadev-pi-harness"]);
const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const PI_CLI = "dist/bundle/cli.js";

const HELP = `Usage: brigadev [--link | --isolated | --home <path>] [pi arguments...]
       brigadev home [link | isolated | <path>]

Opens Pi with brigadev loaded, without adding it to any settings.json.

Homes:
  (default)       its own home, ~/.brigadev/.launcher/agent (sign in there with /login)
  --link          your pi home: PI_CODING_AGENT_DIR, else ~/.pi/agent
  --isolated      the default home, overriding a saved choice
  --home <path>   any folder

  brigadev home              print the active home
  brigadev home link         make --link the default (also: isolated, or a path)

Resume a session with: brigadev [--home <path>] --session <id>
Launcher flags come first; everything else, and everything after --, goes to Pi.
Pi subcommands (${PI_SUBCOMMANDS.join(", ")}) run against the selected home.
Pi's own options: pi --help
`;

class Exit extends Error {
	/** @param {number} code @param {string} message */
	constructor(code, message) {
		super(message);
		this.code = code;
	}
}

const usage = (message) => new Exit(2, `brigadev: ${message}. Run 'brigadev --help'.`);
const failure = (message) => new Exit(1, `brigadev: ${message}`);

/** `~` and `~/x` relative to the user's home; anything else unchanged. */
function expandHome(path, homedir) {
	return path === "~" ? homedir : path.startsWith("~/") ? join(homedir, path.slice(2)) : path;
}

/** `~/.brigadev`, or `BRIGADEV_HOME` (trimmed, `~` expanded) when set; same rule as lib/repo-docs.ts brigadevHome. */
export function brigadevHome(env, homedir) {
	const override = env.BRIGADEV_HOME?.trim();
	return override ? resolve(expandHome(override, homedir)) : join(homedir, ".brigadev");
}

function launcherPaths(deps) {
	const root = join(brigadevHome(deps.env, deps.homedir), ".launcher");
	return { root, config: join(root, "config.json"), isolated: join(root, "agent") };
}

/** Splits argv into launcher flags, an optional `home` command, and what goes to Pi. */
export function parseArgs(argv) {
	const flags = { link: false, isolated: false, home: undefined, help: false };
	let i = 0;
	for (; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--link") flags.link = true;
		else if (arg === "--isolated") flags.isolated = true;
		else if (arg === "--help" || arg === "-h") flags.help = true;
		else if (arg === "--home" || arg.startsWith("--home=")) {
			const value = arg === "--home" ? argv[++i] : arg.slice("--home=".length);
			if (!value || value.startsWith("-")) throw usage("--home needs a path");
			flags.home = value;
		} else break;
	}
	if ([flags.link, flags.isolated, flags.home !== undefined].filter(Boolean).length > 1) {
		throw usage("use only one of --link, --isolated, --home");
	}
	const rest = argv.slice(i);
	const anyFlag = i > 0;
	if (flags.help) return { flags, help: true, passthrough: [] };
	if (rest[0] === "home") {
		if (anyFlag) throw usage("'home' must come first, without launcher flags");
		const options = rest.slice(1);
		if (options.length > 1) throw usage("'home' takes at most one argument");
		if (options[0]?.startsWith("-")) throw usage(`'home' does not take ${options[0]}`);
		if (options[0] === "") throw usage("'home' needs link, isolated, or a path");
		return { flags, home: { value: options[0] }, passthrough: [] };
	}
	const end = rest.indexOf("--");
	const beforeEnd = end === -1 ? rest : rest.slice(0, end);
	if (beforeEnd.some((arg) => arg === "--agent-dir" || arg.startsWith("--agent-dir="))) {
		throw usage("use --home instead of --agent-dir; resume a session with 'brigadev [--home <path>] --session <id>'");
	}
	return {
		flags,
		passthrough: rest,
		piSubcommand: PI_SUBCOMMANDS.includes(rest[0]) ? rest[0] : undefined,
		noApprove: beforeEnd.some((arg) => arg === "-na" || arg === "--no-approve"),
	};
}

/** The launcher config: `{}` when absent; exit 1 naming the file when it is not a JSON object or `home` is not a string. */
function readConfig(path, fs) {
	if (!fs.existsSync(path)) return {};
	let parsed;
	try {
		parsed = JSON.parse(fs.readFileSync(path, "utf8"));
	} catch {
		throw failure(`${path} is not valid JSON; fix or delete it`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw failure(`${path} must hold a JSON object; fix or delete it`);
	if (parsed.home !== undefined && typeof parsed.home !== "string") throw failure(`${path}: "home" must be a string; fix or delete it`);
	return parsed;
}

function writeConfig(paths, config, fs) {
	fs.mkdirSync(paths.root, { recursive: true, mode: 0o700 });
	const temp = `${paths.config}.${process.pid}.tmp`;
	try {
		fs.writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
		fs.renameSync(temp, paths.config);
	} catch (error) {
		fs.rmSync(temp, { force: true });
		throw error;
	}
}

function linkDir(deps) {
	const exported = deps.env.PI_CODING_AGENT_DIR;
	return exported ? resolve(deps.cwd, expandHome(exported, deps.homedir)) : join(deps.homedir, ".pi", "agent");
}

/** Mode and directory from a saved or given value: `link`, `isolated`, or a path. */
function homeFromValue(value, deps, paths) {
	if (value === "link") return { mode: "link", dir: linkDir(deps) };
	if (value === "isolated") return { mode: "isolated", dir: paths.isolated };
	return { mode: "path", dir: resolve(deps.cwd, expandHome(value, deps.homedir)) };
}

/** Flag, then the saved config, then the isolated default. */
export function resolveHome(flags, config, deps, paths) {
	if (flags.link) return homeFromValue("link", deps, paths);
	if (flags.isolated) return homeFromValue("isolated", deps, paths);
	if (flags.home !== undefined) return { mode: "path", dir: resolve(deps.cwd, expandHome(flags.home, deps.homedir)) };
	if (config.home) return homeFromValue(config.home, deps, paths);
	return homeFromValue("isolated", deps, paths);
}

function isExecutable(path, fs) {
	try {
		fs.accessSync(path, constants.X_OK);
		return fs.statSync(path).isFile();
	} catch {
		return false;
	}
}

function readJson(path, fs) {
	try {
		return JSON.parse(fs.readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
}

/** `BRIGADEV_PI`, then `pi` on PATH, then the adjacent Pi package (nested, then sibling), run with node. */
export function resolvePi(deps) {
	const { env, fs } = deps;
	const custom = env.BRIGADEV_PI;
	if (custom) {
		if (!isExecutable(custom, fs)) throw failure(`BRIGADEV_PI=${custom} is not an executable file`);
		return { command: custom, args: [] };
	}
	for (const dir of (env.PATH ?? "").split(":").filter(Boolean)) {
		const candidate = join(dir, "pi");
		if (isExecutable(candidate, fs)) return { command: candidate, args: [] };
	}
	const candidates = [join(deps.packageRoot, "node_modules", PI_PACKAGE), join(deps.packageRoot, "..", PI_PACKAGE)];
	for (const dir of candidates) {
		const meta = readJson(join(dir, "package.json"), fs);
		const bin = typeof meta?.bin === "object" ? meta.bin?.pi : undefined;
		const cli = join(dir, PI_CLI);
		if (meta?.name === PI_PACKAGE && bin === PI_CLI && fs.existsSync(cli)) return { command: deps.execPath, args: [cli] };
	}
	throw failure(`Pi not found. Set BRIGADEV_PI to a pi executable, put pi on your PATH, or install ${PI_PACKAGE} next to brigadev.`);
}

/** True when a settings `packages` source names this package: npm name, a git/http(s)/ssh source of the repo, or a local path to it. */
function namesBrigadev(source, baseDir, deps) {
	if (/^npm:/.test(source)) return new RegExp(`^npm:(?:${PACKAGE_NAMES.join("|")})(?:@.+)?$`).test(source);
	if (/^(?:git:|https?:\/\/|ssh:\/\/)/.test(source)) return REPO_NAMES.includes(repoSegment(source));
	const dir = resolve(baseDir, expandHome(source, deps.homedir));
	return PACKAGE_NAMES.includes(readJson(join(dir, "package.json"), deps.fs)?.name);
}

/**
 * The repository segment of a git or URL source, lowercased without `.git` (GitHub names are case-insensitive): the path's second
 * segment after the scheme, an ssh user, and the host, cut at a `@ref`, `#ref`, or `?query`. `git:host/owner/repo@ref`,
 * `git:git@host:owner/repo.git`, `ssh://git@host/owner/repo`, and `https://host/owner/repo/tree/main` all give `repo`.
 */
function repoSegment(source) {
	const rest = source.replace(/^(?:git:|https?:\/\/|ssh:\/\/)/, "").replace(/^[^/:@]+@/, "");
	const path = rest.replace(/^[^/:]+[/:]/, "/").split(/[@#?]/)[0];
	const repo = path.split("/").filter(Boolean)[1] ?? "";
	return repo.toLowerCase().replace(/\.git$/, "");
}

function declaresBrigadev(settingsPath, deps) {
	const packages = readJson(settingsPath, deps.fs)?.packages;
	if (!Array.isArray(packages)) return false;
	return packages.some((entry) => {
		const source = typeof entry === "string" ? entry : entry && typeof entry === "object" ? entry.source : undefined;
		return typeof source === "string" && namesBrigadev(source, dirname(settingsPath), deps);
	});
}

/** Where brigadev is already declared, if anywhere: the home's settings, then the project's (skipped under -na). */
export function findDeclaration(homeDir, parsed, deps) {
	if (declaresBrigadev(join(homeDir, "settings.json"), deps)) return "home";
	if (!parsed.noApprove && declaresBrigadev(join(deps.cwd, ".pi", "settings.json"), deps)) return "project";
	return undefined;
}

function homeCommand(value, deps, paths, config) {
	if (value === undefined) {
		const home = resolveHome({}, config, deps, paths);
		return { kind: "exit", code: 0, stdout: `${home.mode} ${home.dir}\n`, stderr: "" };
	}
	const saved = value === "link" || value === "isolated" ? value : resolve(deps.cwd, expandHome(value, deps.homedir));
	writeConfig(paths, { ...config, home: saved }, deps.fs);
	return { kind: "exit", code: 0, stdout: `Saved home: ${saved}\n`, stderr: "" };
}

/** The first-run settings a seeded home gets: `assets/launcher-settings.json`, verbatim, after checking it is a JSON object. */
function readSeed(deps) {
	const path = join(deps.packageRoot, "assets", "launcher-settings.json");
	let text;
	try {
		text = deps.fs.readFileSync(path, "utf8");
		const value = JSON.parse(text);
		if (value && typeof value === "object" && !Array.isArray(value)) return text;
	} catch {
		// unreadable or not JSON: reported below
	}
	throw failure(`${path} is missing or is not a JSON object; reinstall brigadev`);
}

/**
 * Writes the seed into a home that has no settings.json, in one exclusive write: a file a concurrent launch created
 * meanwhile is kept. On another error, removes the home when this run created it (only if still empty), then rethrows.
 */
function seedSettings(dir, seed, created, deps) {
	try {
		deps.fs.writeFileSync(join(dir, "settings.json"), seed, { flag: "wx", mode: 0o600 });
	} catch (error) {
		if (error?.code === "EEXIST") return;
		if (created) {
			try {
				deps.fs.rmdirSync(dir);
			} catch {
				// not empty (a partial file): keep it, report the write error
			}
		}
		throw error;
	}
}

/** Decides one launch: an exit (help, home, errors) or the Pi process to spawn. Creates a missing non-link home. */
export function run(argv, deps) {
	try {
		const parsed = parseArgs(argv);
		if (parsed.help) return { kind: "exit", code: 0, stdout: HELP, stderr: "" };
		const paths = launcherPaths(deps);
		const config = readConfig(paths.config, deps.fs);
		if (parsed.home) return homeCommand(parsed.home.value, deps, paths, config);
		const home = resolveHome(parsed.flags, config, deps, paths);
		const runtime = resolvePi(deps);
		let stderr = "";
		const create = home.mode !== "link" && !deps.fs.existsSync(home.dir);
		// Seed only the launcher's own isolated home, or a folder created now: an existing --home folder is the user's.
		const seed = (create || home.mode === "isolated") && !deps.fs.existsSync(join(home.dir, "settings.json")) ? readSeed(deps) : undefined;
		if (create) {
			deps.fs.mkdirSync(home.dir, { recursive: true, mode: 0o700 });
			deps.fs.chmodSync(home.dir, 0o700);
			stderr += `brigadev: created a new home at ${home.dir}. Sign in there with /login, or run 'brigadev --link' to use your pi home.\n`;
		}
		if (seed !== undefined) seedSettings(home.dir, seed, create, deps);
		const declaration = parsed.piSubcommand ? undefined : findDeclaration(home.dir, parsed, deps);
		if (declaration === "project") stderr += `brigadev: using the brigadev declared in ${join(deps.cwd, ".pi", "settings.json")}; it loads only if Pi trusts this project.\n`;
		const inject = !parsed.piSubcommand && !declaration;
		const env = { ...deps.env, PI_CODING_AGENT_DIR: home.dir };
		if (inject) env[LAUNCHER_PACKAGE_ENV] = deps.packageRoot;
		else delete env[LAUNCHER_PACKAGE_ENV];
		const args = [...runtime.args, ...(inject ? ["-e", deps.packageRoot] : []), ...parsed.passthrough];
		return { kind: "spawn", command: runtime.command, args, env, stderr };
	} catch (error) {
		if (error instanceof Exit) return { kind: "exit", code: error.code, stdout: "", stderr: `${error.message}\n` };
		// Creating the home or saving the config failed (a file in the way, no permission): name the path, no stack trace.
		if (error && typeof error === "object" && typeof error.syscall === "string") {
			const where = error.path ? ` ${error.path}` : "";
			return { kind: "exit", code: 1, stdout: "", stderr: `brigadev: could not ${error.syscall}${where} (${error.code ?? error.message})\n` };
		}
		throw error;
	}
}
