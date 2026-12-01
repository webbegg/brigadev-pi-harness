/**
 * What ssh would run on this machine to reach a host, read from its config files (#96). A session push grant covers the code a push runs
 * (`pushCode` in extensions/guard.ts); over ssh that includes the client config, where a `ProxyCommand` or `Match exec` runs a local program.
 *
 * The files are read, never run: `ssh -G` would itself run a `Match exec`. Fails closed: whatever cannot be read for sure counts as a program.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";

export interface SshConfigFs {
	home: string;
	/** The file's text; undefined when it does not exist. Throws when it cannot be read. */
	readFile(path: string): string | undefined;
	/** The names in a folder; undefined when it does not exist. Throws when it cannot be read. */
	listDir(path: string): string[] | undefined;
}

const MISSING = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);
const missing = (error: unknown): boolean => MISSING.has((error as NodeJS.ErrnoException).code ?? "");

/** Larger than any real ssh config: past it (or not a regular file: a FIFO, a device) the file counts as unreadable. */
const MAX_FILE_BYTES = 1 << 20;

/** The real file system, with `home` as the user's home folder. */
export function nodeSshConfigFs(home: string): SshConfigFs {
	return {
		home,
		readFile: (path) => {
			try {
				const stat = statSync(path);
				if (stat.isDirectory()) return undefined;
				if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error(`${path}: not a regular file of at most ${MAX_FILE_BYTES} bytes`);
				return readFileSync(path, "utf8");
			} catch (error) {
				if (missing(error)) return undefined;
				throw error;
			}
		},
		listDir: (path) => {
			try {
				return readdirSync(path);
			} catch (error) {
				if (missing(error)) return undefined;
				throw error;
			}
		},
	};
}

/**
 * The host a git push URL reaches over ssh (lowercase, no user, port, or brackets); null when the URL does not use ssh; undefined when it
 * does but its host cannot be read.
 */
export function sshHost(url: string): string | null | undefined {
	const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url);
	let host: string | undefined;
	if (scheme) {
		if (!["ssh", "git+ssh", "ssh+git"].includes(scheme[1].toLowerCase())) return null;
		const authority = url.slice(scheme[0].length).split("/")[0];
		const bracketed = /^(?:[^@[\]]*@)?\[([^\]]*)\](?::\d*)?$/.exec(authority);
		host = bracketed ? bracketed[1] : /^(?:[^@[\]]*@)?([^@:[\]]+)(?::\d*)?$/.exec(authority)?.[1];
	} else {
		// git's scp-like form, `[user@]host:path`: a colon before any slash; git takes the host from before the first colon.
		if (!/^[^/]*:/.test(url) || url.startsWith("/")) return null;
		const bracketed = /^(?:[^@/:[\]]*@)?\[([^\]]*)\]:/.exec(url);
		host = bracketed ? bracketed[1] : /^(?:[^@/:[\]]*@)?([^@/:[\]]+):/.exec(url)?.[1];
	}
	// Only plain names and addresses: git decodes `%` escapes, and anything else may reach another host than it reads. A colon is only for an
	// IPv6 address (two or more): git splits `[host:port]` into a host and a port.
	if (!host || !/^[A-Za-z0-9._:-]+$/.test(host) || host.split(":").length === 2) return undefined;
	return host.toLowerCase();
}

/** Why the environment may make ssh run a program of its own choosing (askpass without a tty, a security key library), or undefined. */
export function sshEnvReason(env: NodeJS.ProcessEnv): string | undefined {
	if (env.SSH_SK_PROVIDER) return "SSH_SK_PROVIDER loads a library";
	if (env.SSH_ASKPASS && (env.SSH_ASKPASS_REQUIRE || env.DISPLAY)) return "SSH_ASKPASS may run";
	return undefined;
}

/** Settings that run a local program, or load code, when ssh connects. */
const PROGRAM_SETTINGS = new Map(
	["ProxyCommand", "LocalCommand", "KnownHostsCommand", "ProxyJump", "PKCS11Provider", "SecurityKeyProvider", "XAuthLocation"].map((name) => [name.toLowerCase(), name]),
);
/** Values of those settings that run nothing of the user's. */
const NO_PROGRAM = new Set(["none", "internal"]);

/** Where ssh looks for its system config: the OS's, and Homebrew's (whichever `ssh` the PATH picks). */
const SYSTEM_CONFIGS = ["/etc/ssh/ssh_config", "/opt/homebrew/etc/ssh/ssh_config", "/usr/local/etc/ssh/ssh_config"];

/** More files than any real config includes: past it (an `Include` of a wildcard that includes itself) the config counts as unreadable. */
const MAX_FILES = 256;

/** Whether a block applies to the host: surely, surely not, or maybe (a `Match` this reader does not evaluate). */
type Applies = "yes" | "no" | "maybe";

/** The words of one config line, as ssh splits them (quotes, backslashes, a `#` that starts a word ends the line). */
function words(line: string): string[] {
	const out: string[] = [];
	let word: string | undefined;
	let quote: string | undefined;
	for (let i = 0; i < line.length; i++) {
		const char = line[i];
		if (quote) {
			if (char === quote) quote = undefined;
			else if (char === "\\" && (line[i + 1] === quote || line[i + 1] === "\\")) word += line[++i];
			else word += char;
		} else if (/\s/.test(char)) {
			if (word !== undefined) out.push(word);
			word = undefined;
		} else if (char === "#" && word === undefined) {
			break;
		} else if (char === '"' || char === "'") {
			quote = char;
			word ??= "";
		} else if (char === "\\" && i + 1 < line.length) {
			word = (word ?? "") + line[++i];
		} else {
			word = (word ?? "") + char;
		}
	}
	if (word !== undefined) out.push(word);
	// `Keyword=value` and `Keyword = value` are `Keyword value`.
	const eq = out[0]?.indexOf("=") ?? -1;
	if (eq > 0) out.splice(0, 1, out[0].slice(0, eq), ...(out[0].length > eq + 1 ? [out[0].slice(eq + 1)] : []));
	else if (out[1]?.startsWith("=")) out.splice(1, 1, ...(out[1].length > 1 ? [out[1].slice(1)] : []));
	return out;
}

const glob = (pattern: string): RegExp =>
	new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");

/** ssh's `Host` rule: a negated pattern that matches excludes the host; otherwise any pattern that matches includes it. */
function hostMatches(patterns: readonly string[], host: string): boolean {
	let matched = false;
	for (const pattern of patterns) {
		const negated = pattern.startsWith("!");
		if (!glob(negated ? pattern.slice(1) : pattern).test(host)) continue;
		if (negated) return false;
		matched = true;
	}
	return matched;
}

/** A result inside a block that applies `outer`: it applies only as surely as the block around it. */
const within = (outer: Applies, result: Applies): Applies => (outer === "no" || result === "no" ? "no" : outer === "maybe" || result === "maybe" ? "maybe" : "yes");

const MAX_INCLUDE_DEPTH = 16;

/**
 * Why ssh may run a local program (or load code) when it connects to `host`, read from `.ssh/config` in each of `homes`, the system configs
 * (`SYSTEM_CONFIGS`), and the files they `Include`; undefined when it surely does not. Any `Match exec` counts (ssh runs it while reading the
 * config); a setting under a `Match` other than `Match all` counts as applying; `CanonicalizeHostname`, `Match final`, and `Match canonical`
 * count (ssh reads the config again for another name).
 */
export function sshProgramReason(host: string, fs: SshConfigFs, homes: readonly string[] = [fs.home]): string | undefined {
	const target = host.toLowerCase();
	let files = 0;

	const expandInclude = (arg: string, base: string, home: string): string[] | string => {
		if (/[%$]/.test(arg)) return `Include ${arg}: a token or variable`;
		if (arg.startsWith("~") && !arg.startsWith("~/")) return `Include ${arg}: another user's home`;
		const path = arg.startsWith("~/") ? `${home}/${arg.slice(2)}` : arg.startsWith("/") ? arg : `${base}/${arg}`;
		const slash = path.lastIndexOf("/");
		const dir = path.slice(0, slash);
		const name = path.slice(slash + 1);
		if (/[*?[]/.test(dir)) return `Include ${arg}: a wildcard in a folder name`;
		if (!/[*?[]/.test(name)) return [path];
		if (name.includes("[")) return `Include ${arg}: a bracket wildcard`;
		const names = fs.listDir(dir) ?? [];
		// As glob(3): a wildcard matches a leading dot only when the pattern starts with one.
		return names.filter((entry) => (name.startsWith(".") || !entry.startsWith(".")) && glob(name).test(entry)).sort().map((entry) => `${dir}/${entry}`);
	};

	/** Reads `path` with `outer` the state of the block that included it; ssh keeps no `Host` it reads there when `outer` is "no". */
	const read = (path: string, base: string, home: string, outer: Applies, depth: number): string | undefined => {
		if (depth > MAX_INCLUDE_DEPTH) return `${path}: Include nested too deep`;
		if (++files > MAX_FILES) return `${path}: too many files included`;
		let text: string | undefined;
		try {
			text = fs.readFile(path);
		} catch {
			return `cannot read ${path}`;
		}
		if (text === undefined) return undefined;
		let applies = outer;
		for (const line of text.split(/\r?\n/)) {
			// ssh reads a line only up to a NUL.
			const [keyword, ...args] = words(line.split("\0")[0]);
			if (keyword === undefined) continue;
			const key = keyword.toLowerCase();
			if (key === "host") {
				applies = within(outer, hostMatches(args, target) ? "yes" : "no");
			} else if (key === "match") {
				if (args.some((arg) => /^!?exec(=|$)/i.test(arg))) return `${path}: Match exec runs a program while ssh reads its config`;
				// ssh reads the whole config again, matching `Host` against the `Hostname` it found, which this reader does not follow.
				const again = args.find((arg) => /^!?(final|canonical)$/i.test(arg));
				if (again) return `${path}: Match ${again.replace(/^!/, "").toLowerCase()} reads the config again for another name`;
				applies = within(outer, args.length === 1 && args[0].toLowerCase() === "all" ? "yes" : "maybe");
			} else if (key === "include") {
				for (const arg of args) {
					let paths: string[] | string;
					try {
						paths = expandInclude(arg, base, home);
					} catch {
						return `cannot read the folder of Include ${arg} in ${path}`;
					}
					if (typeof paths === "string") return `${path}: ${paths}`;
					for (const included of paths) {
						const reason = read(included, base, home, applies, depth + 1);
						if (reason) return reason;
					}
				}
			} else if (applies !== "no") {
				const setting = PROGRAM_SETTINGS.get(key);
				if (setting && !NO_PROGRAM.has(args[0]?.toLowerCase() ?? "")) return `${path}: ${setting} for ${host}`;
				if (key === "canonicalizehostname" && ["yes", "always"].includes(args[0]?.toLowerCase() ?? "")) return `${path}: CanonicalizeHostname for ${host}`;
			}
		}
		return undefined;
	};

	for (const home of new Set(homes)) {
		const reason = read(`${home}/.ssh/config`, `${home}/.ssh`, home, "yes", 0);
		if (reason) return reason;
	}
	// A system config's `~/` is the account's home, which `$HOME` may not be: read once for each.
	for (const home of new Set(homes)) {
		for (const system of SYSTEM_CONFIGS) {
			const reason = read(system, system.slice(0, system.lastIndexOf("/")), home, "yes", 0);
			if (reason) return reason;
		}
	}
	return undefined;
}
