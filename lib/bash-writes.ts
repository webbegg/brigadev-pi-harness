// Finds the files a shell command writes by their literal names. Best effort,
// like the command classifier: variables, substitutions, globs, and scripts
// run by an interpreter are not expanded or followed. Those writes are caught
// after the fact by the worktree snapshot comparison.

import { relative, resolve, sep } from "node:path";
import { basename, blankComments, blankConditionals, blankHeredocs, collapseExpansions, dashReading, hiddenSubstitutions, joinContinuations, SHELLS, tokenize, unwrap } from "./command-classifier.ts";
import { isWithinSurfaces } from "./edit-surfaces.ts";
import { canonicalPath, expandHome, isInside } from "./paths.ts";

// Words the shell treats as syntax in front of a command.
const LEADING_KEYWORDS = new Set(["then", "do", "else", "elif", "if", "while", "until", "!", "{"]);
const DEVICE_SINKS = /^\/dev\//;
// Anything the shell would expand before opening the file.
const UNRESOLVABLE = /[$`*?[\]{}]/;
const HOME_VARIABLE = /^(?:\$HOME|\$\{HOME\})(?=\/|$)/;

interface OptionSpec {
	/** Short options that take a value (attached or as the next word). */
	valueShort?: string;
	/** Short options that take an attached value only (sed -i[SUFFIX]). */
	attachedShort?: string;
	/** Long options that take a value (`--name=value` or `--name value`). */
	valueLong?: readonly string[];
}

interface ParsedArgs {
	positionals: string[];
	/** Option name (without dashes) to its value, "" when it has none. */
	options: Map<string, string[]>;
}

function parseArgs(args: readonly string[], spec: OptionSpec = {}): ParsedArgs {
	const positionals: string[] = [];
	const options = new Map<string, string[]>();
	const add = (name: string, value: string) => options.set(name, [...(options.get(name) ?? []), value]);
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--") {
			positionals.push(...args.slice(i + 1));
			break;
		}
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
			if (eq !== -1) add(name, arg.slice(eq + 1));
			else if (spec.valueLong?.includes(name)) add(name, args[++i] ?? "");
			else add(name, "");
			continue;
		}
		if (arg.length > 1 && arg.startsWith("-")) {
			for (let j = 1; j < arg.length; j++) {
				const letter = arg[j];
				const rest = arg.slice(j + 1);
				if (spec.attachedShort?.includes(letter)) {
					add(letter, rest);
					break;
				}
				if (spec.valueShort?.includes(letter)) {
					add(letter, rest || (args[++i] ?? ""));
					break;
				}
				add(letter, "");
			}
			continue;
		}
		positionals.push(arg);
	}
	return { positionals, options };
}

const has = (parsed: ParsedArgs, ...names: string[]) => names.some((n) => parsed.options.has(n));

/** A command's name and its arguments, as `commandTargets` reads them. */
interface Command {
	name: string;
	args: string[];
	/** The name holds only substitutions or variables (the tokenizer's `dynamic`): `$` of `$(true) tee f`, `` `a`$ ``. */
	dynamic?: true;
}

/** Raw (unresolved) file arguments the command writes. */
function commandTargets(name: string, args: string[]): string[] {
	switch (name) {
		case "tee":
			return parseArgs(args).positionals;
		case "touch":
			return parseArgs(args, { valueShort: "rtd", valueLong: ["reference", "date", "time"] }).positionals;
		case "mkdir":
			return parseArgs(args, { valueShort: "m", valueLong: ["mode", "context"] }).positionals;
		case "truncate":
			return parseArgs(args, { valueShort: "sr", valueLong: ["size", "reference"] }).positionals;
		case "sed": {
			const parsed = parseArgs(args, { valueShort: "efl", attachedShort: "i", valueLong: ["expression", "file", "line-length"] });
			if (!has(parsed, "i", "in-place")) return [];
			// The script is the first word unless -e/-f supplied it. BSD sed's `-i ''` leaves an empty word.
			const files = parsed.positionals.filter((p) => p !== "");
			return has(parsed, "e", "f", "expression", "file") ? files : files.slice(1);
		}
		case "cp":
		case "mv":
		case "install":
		case "ln": {
			const parsed = parseArgs(args, { valueShort: "tSmog", valueLong: ["target-directory", "suffix", "mode", "owner", "group"] });
			const dir = parsed.options.get("t") ?? parsed.options.get("target-directory");
			if (dir) return [dir[dir.length - 1]];
			return parsed.positionals.length >= 2 ? [parsed.positionals[parsed.positionals.length - 1]] : [];
		}
		default:
			return [];
	}
}

function isDescriptorDuplication(op: string, target: string): boolean {
	return op === ">&" && /^(\d+-?|-)$/.test(target);
}

/**
 * Absolute paths of the files the command writes by literal name, in order
 * of appearance. Relative names resolve against `cwd`, following literal
 * `cd` commands. Targets the shell would expand are skipped, as are
 * `/dev/*` sinks and descriptor duplication such as `2>&1`.
 */
export function extractWriteTargets(command: string, cwd: string): string[] {
	const found: string[] = [];
	let dir: string | undefined = cwd;

	const add = (word: string) => {
		// `$HOME/…` and `${HOME}/…` are the common spellings of `~/…`: resolved like it, the one variable that is.
		const raw = word.replace(HOME_VARIABLE, "~");
		if (raw === "" || raw === "-" || UNRESOLVABLE.test(raw)) return;
		const expanded = expandHome(raw);
		if (DEVICE_SINKS.test(expanded)) return;
		if (!expanded.startsWith("/") && dir === undefined) return;
		const path = resolve(dir ?? "/", expanded);
		if (!found.includes(path)) found.push(path);
	};

	// Also read with its comments blanked (a tokenizer that does not know them reads `true # \<newline>tee f` as one comment line), with
	// its line continuations joined (`joinContinuations`), with its backticks and `${…}` as one dynamic word, as the
	// classifier reads it (`${X:-a b} tee f` may run `tee f`), and as dash reads it (`dashReading`): more targets, never fewer. Each other
	// reading's cds end with it. What another reading runs gets its own other readings once more, then is read as it is (no blow-up).
	const walk = (text: string, depth = 0, others = 0) => {
		if (others < 2) {
			const blanked = blankHeredocs(text);
			const readings = new Set<string>();
			const uncommented = blankComments(blanked);
			for (const base of new Set([blanked, uncommented, joinContinuations(blanked), joinContinuations(uncommented)])) {
				const dash = dashReading(base);
				for (const reading of [base, dash, collapseExpansions(base, true), collapseExpansions(dash, true)]) readings.add(reading);
			}
			readings.delete(blanked);
			for (const reading of readings) {
				const at = dir;
				walkText(reading, depth, others + 1);
				dir = at;
			}
		}
		walkText(text, depth, others);
	};

	const walkText = (text: string, depth: number, others: number) => {
		// Directory to return to at each open `(`: a subshell's cd ends at its `)`.
		const scopes: Array<string | undefined> = [];
		// Every directory a segment starts in: where a backtick or quoted `$(…)` runs is one of them.
		const dirs = new Set<string | undefined>([dir]);
		// Open `case` statements, as the scope depth they started at: while one is
		// innermost, a `)` with no `(` to close ends a pattern, not a subshell.
		const cases: number[] = [];
		// The command each open `(` interrupted, and the last command read: after a substitution's `)` its words go on.
		const interrupted: Array<Command | undefined> = [];
		let last: Command | undefined;
		for (const segment of tokenize(blankConditionals(blankHeredocs(text)), { redirections: true })) {
			let resumed: Command | undefined;
			if (segment.before === "(") {
				scopes.push(dir);
				interrupted.push(last);
			} else if (segment.before === ")" && scopes.length > 0 && (segment.continues || cases[cases.length - 1] !== scopes.length)) {
				// The tokenizer's `continues` settles it: that `)` closed a substitution (a quoted `'case'` inside it opened no case).
				dir = scopes.pop();
				resumed = interrupted.pop();
				// A case cannot outlive the parens around it.
				while (cases.length > 0 && cases[cases.length - 1] > scopes.length) cases.pop();
			}
			last = undefined;
			dirs.add(dir);

			for (const redirect of segment.redirects) {
				if (!isDescriptorDuplication(redirect.op, redirect.target)) add(redirect.target);
			}

			// A file an input redirection reads (`< in`, `<in`, `0< in`, `<<< text`) is not one the command writes.
			// Nor is the rest of a substitution's word (`$(pwd)/x`): the word before the substitution already stands for it.
			const kept = segment.argv.map((_, index) => index).filter((index) => !segment.inputs?.includes(index) && !(segment.joined && index === 0));
			const words = kept.map((index) => segment.argv[index]);
			const dynamic = kept.flatMap((index, at) => (segment.dynamic?.includes(index) ? [at] : []));
			// `tee <(true) f`: f is tee's argument, read with the words before the substitution (a `cd` among them runs no cd).
			// When the substitution was the whole command name (`$(true) tee f`, `nice $(true) tee f`, `` `a`$(b) tee f ``), it may
			// print nothing: the words are then a command of their own, read below.
			if (segment.continues && resumed && !(resumed.dynamic && resumed.args.length === 0 && !segment.joined)) {
				last = { name: resumed.name, args: [...resumed.args, ...words] };
				for (const raw of commandTargets(last.name, last.args)) add(raw);
				continue;
			}
			let lead = 0;
			while (lead < words.length && LEADING_KEYWORDS.has(words[lead])) lead++;
			const command = words.slice(lead);
			// A name made only of backticks, quoted substitutions, or variables may print nothing or a wrapper: unwrap reads past it.
			const { argv } = unwrap(command, dynamic.map((at) => at - lead));
			if (argv.length === 0) continue;
			// `case WORD in` is one segment; a lone `case` is a pattern (`case) …;;`).
			if (command[0] === "case" && command.length > 1) cases.push(scopes.length);
			else if (command[0] === "esac") cases.pop();
			const name = basename(argv[0]);
			const args = argv.slice(1);
			last = dynamic.includes(lead + command.length - argv.length) ? { name, args, dynamic: true } : { name, args };

			if (name === "cd") {
				const target = args.find((a) => !a.startsWith("-"))?.replace(HOME_VARIABLE, "~");
				dir = target !== undefined && target !== "-" && !UNRESOLVABLE.test(target) && dir !== undefined ? resolve(dir, expandHome(target)) : undefined;
			} else if (SHELLS.has(name) || name === "eval") {
				const scriptIndex = name === "eval" ? -1 : args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
				const script = name === "eval" ? args.join(" ") : scriptIndex >= 0 ? args[scriptIndex + 1] : undefined;
				if (script) {
					// eval runs in this shell, so its cd carries on; a new shell's does not.
					const outer = dir;
					walk(script, 0, others);
					if (name !== "eval") dir = outer;
				}
			} else {
				for (const raw of commandTargets(name, args)) add(raw);
			}
		}
		// What a backtick or a double-quoted `$(…)` runs (#117): `tokenize` keeps it in one word. Its place among the cds is not known,
		// so a relative target is resolved from each directory the command passes through (more targets, never fewer).
		if (depth >= 4) return;
		const after = dir;
		for (const inner of hiddenSubstitutions(blankHeredocs(text))) {
			for (const from of dirs) {
				dir = from;
				walk(inner, depth + 1, others);
			}
		}
		dir = after;
	};

	walk(command);
	return found;
}

/**
 * Project-relative paths the command writes by literal name that are inside
 * `root` but outside `surfaces`. Targets outside the root are not judged here.
 */
export function writesOutsideSurfaces(command: string, cwd: string, root: string, surfaces: readonly string[]): string[] {
	const canonicalRoot = canonicalPath(root);
	const violations: string[] = [];
	for (const target of extractWriteTargets(command, cwd)) {
		const absolute = canonicalPath(target);
		if (!isInside(canonicalRoot, absolute)) continue;
		const rel = relative(canonicalRoot, absolute).split(sep).join("/");
		if (rel !== "" && !isWithinSurfaces(rel, surfaces) && !violations.includes(rel)) violations.push(rel);
	}
	return violations;
}
