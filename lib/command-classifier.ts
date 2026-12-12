// Recognizes risky shell commands by their executable form. This is a
// best-effort guard, not a sandbox: it does not expand variables, load
// scripts, or follow aliases. Unknown shapes are allowed, never guessed.

import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { canonicalPath } from "./paths.ts";

export const COMMAND_KIND = {
	DESTRUCTIVE: "destructive",
	DELIVERY: "delivery",
	PUBLISH: "publish",
	PRIVILEGED: "privileged",
	/** Changes installed dependencies or the environment (npm install, pip install, brew upgrade). */
	DEPENDENCY: "dependency",
} as const;
export type CommandKind = (typeof COMMAND_KIND)[keyof typeof COMMAND_KIND];

export interface CommandMatch {
	kind: CommandKind;
	reason: string;
	/** Catastrophic forms that are never allowed, whatever the mode. */
	hardDeny?: boolean;
	/** A `git commit` (set on that match only; kind and reason are unchanged). */
	commit?: boolean;
	/** Delivery the user approves every time, whatever the mode (`git push`, `gh pr create`): yolo does not waive it. */
	alwaysConfirm?: boolean;
	/**
	 * Set with `commit` when it may not run in the session's directory or on
	 * its current branch: a preceding `cd`, branch switch, or `-C`/`--git-dir`/
	 * `--work-tree` style redirection.
	 */
	elsewhere?: boolean;
	/**
	 * Set on a `git push` that may be the only push a "yes for this session" covers: a literal `git push [-u|-q|-v|-n] [<remote> [<branch>]]`
	 * (`remote` and `ref` as written; none: git's default), with no git option before `push`, no wrapper, variable, or substitution, and no
	 * other command in the whole command line but `gh` and comments (a `git config` or a move before it could change where it lands).
	 * The guard still asks git where it lands. Dropped by a move before it.
	 */
	push?: { remote?: string; ref?: string };
}

/** A commit or a push may not run where the guard reads the branch facts: a move, a branch switch, or a git location setting before it. */
function markElsewhere(match: CommandMatch): void {
	if (match.commit) match.elsewhere = true;
	delete match.push;
}

const SEPARATORS = new Set([";", "&&", "||", "|", "&", "\n", "(", ")"]);
// Syntax words that can lead a segment (`then rm -rf x`, `{ git push; }`); the command follows them. `time` is a wrapper.
const RESERVED_WORDS = new Set(["{", "}", "!", "if", "then", "elif", "else", "fi", "while", "until", "do", "done"]);
const WRAPPERS = new Set(["sudo", "doas", "env", "command", "builtin", "nohup", "time", "nice", "exec", "xargs", "timeout", "caffeinate"]);

/**
 * A wrapper's options that take a value as the next word (`sudo -u root`, `nice -n 5`): short letters, and long names. `env -S` is not one:
 * its value is the command (`splitString`).
 */
const WRAPPER_VALUE_OPTIONS: Record<string, { short: string; long: readonly string[] }> = {
	sudo: { short: "CDgpRrtTUu", long: ["--close-from", "--chdir", "--group", "--prompt", "--chroot", "--role", "--type", "--command-timeout", "--other-user", "--user", "--host"] },
	doas: { short: "Cu", long: [] },
	env: { short: "uCPLU", long: ["--unset", "--chdir"] },
	nice: { short: "n", long: ["--adjustment"] },
	timeout: { short: "sk", long: ["--signal", "--kill-after"] },
	xargs: { short: "IJLnPsEdaRS", long: ["--arg-file", "--delimiter", "--max-args", "--max-chars", "--max-procs", "--process-slot-var"] },
	time: { short: "of", long: ["--output", "--format"] },
	exec: { short: "a", long: [] },
	caffeinate: { short: "tw", long: [] },
};

/** How many words a wrapper option takes at `args[0]`: 2 when its value is the next word, 1 otherwise. */
function wrapperOptionWidth(wrapper: string, args: readonly string[]): number {
	const options = WRAPPER_VALUE_OPTIONS[wrapper];
	const option = args[0];
	if (!options || args.length < 2) return 1;
	if (option.startsWith("--")) return options.long.includes(option) ? 2 : 1;
	// A short cluster: the first letter that takes a value takes the rest of the word, or the next word when it is last (`-Eu root`).
	for (let i = 1; i < option.length; i++) if (options.short.includes(option[i])) return i === option.length - 1 ? 2 : 1;
	return 1;
}

/** `env -S '<cmd> …'` (`-S<cmd>`, `--split-string[=]`) at `args[0]`: the words env runs, split at blanks, then the rest; undefined otherwise. */
function splitString(args: readonly string[]): string[] | undefined {
	const option = args[0];
	const separate = option === "-S" || option === "--split-string";
	if (!separate && !/^-S.|^--split-string=/.test(option)) return undefined;
	const value = separate ? (args[1] ?? "") : option.replace(/^-S|^--split-string=/, "");
	return [...value.split(/\s+/).filter(Boolean), ...args.slice(separate ? 2 : 1)];
}
export const SHELLS = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh"]);
// Commands whose arguments are data (search patterns, text), not actions.
const TEXT_COMMANDS = new Set(["grep", "rg", "ag", "echo", "printf", "cat", "less", "head", "tail", "sed", "awk", "jq", "wc"]);
const PROTECTED_NAMES = new Set(["main", "master"]);
const CATASTROPHIC_RM_TARGETS = new Set(["/", "/*", "~", "~/", "~/*", "$HOME", "${HOME}", "$HOME/", "${HOME}/", ".", "./", "..", "../", "*", "/Users", "/home", "/usr", "/etc", "/var", "/System"]);

export interface Redirect {
	/** Output operator: >, >>, >|, >&, &>, &>>. */
	op: string;
	target: string;
}

export interface Segment {
	argv: string[];
	/** Separator that precedes this segment ("" for the first one). */
	before: string;
	/** Output redirections; only filled when tokenizing with `redirections`. */
	redirects: Redirect[];
	/**
	 * Indexes in `argv` of the words of an input redirection: the operator (`<`, `0<`, `<<<`, or with its file attached: `<in`) and a
	 * separate file after it. They stay in `argv`; only filled when tokenizing with `redirections`.
	 */
	inputs?: number[];
	/**
	 * This segment starts at the `)` of a substitution (`$(…)`, `<(…)`, `>(…)`): its words go on with the command the substitution
	 * interrupted (`tee <(true) f` writes f). Only set when tokenizing with `redirections`.
	 */
	continues?: true;
	/** With `continues`: `argv[0]` is the rest of the substitution's word (`$(pwd)/x`), not a word of its own. */
	joined?: true;
	/**
	 * Indexes in `argv` of the words made only of substitutions and variables (`` `x` ``, `"$(x)"`, `$X`, `"${X}"`, the `$` before an
	 * unquoted `$(`), with no literal character: as a command name they may print nothing or a wrapper, so the words after them
	 * may be the command (see `unwrap`). Set in both modes, when there is one.
	 */
	dynamic?: number[];
}

/** What a marked backtick or `${…}` may hold: no blank, separator, quote, escape, or backtick, so it stays inside one word of `tokenize`. */
const SPLITS_OR_QUOTES = /[\s;&|()<>'"\\`]/;

/**
 * Index just past a variable expansion at `i` (`$NAME`, `${…}`, `$1`, `$@`, ...), or -1: also for an unclosed `${`, and for a `${…}`
 * holding what `tokenize` splits or quotes (`${x:-$(rm -rf ~)}`), whose words are commands of their own there.
 */
function variableEnd(text: string, i: number): number {
	if (text[i] !== "$") return -1;
	if (text[i + 1] === "{") {
		// `braceEnd`, as bash ends it (`${X:-{a}` at the first `}`), and linear on runs of unclosed ones: a body that holds a quote, a
		// backtick, or `$(` is no variable whichever `}` ends it.
		const end = braceEnd(text, i);
		return text[end - 1] === "}" && end - 1 > i + 2 && !SPLITS_OR_QUOTES.test(text.slice(i + 2, end - 1)) ? end : -1;
	}
	const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i + 1))?.[0];
	if (name) return i + 1 + name.length;
	return /[0-9@*#?$!-]/.test(text[i + 1] ?? "") ? i + 2 : -1;
}

// An input operator with nothing attached: the next word is what it reads.
const INPUT_OPERATOR_ONLY = /^\d*(?:<<<|<<-?|<&|<)$/;

/** Characters that end a word for bash: blanks and operator characters. */
const WORD_END = new Set([" ", "\t", "\n", ";", "&", "|", "(", ")", "<", ">"]);

/** Index just past the region that opens at `i` and that bash reads as one piece of a word (a quote, `$'…'`, a backtick, `${…}`, an escape); -1 if none opens there. Unclosed: the end. */
function opaqueEnd(text: string, i: number): number {
	const ch = text[i];
	const scan = (from: number, close: string, escapes: boolean, nest?: string): number => {
		let depth = 1;
		for (let j = from; j < text.length; j++) {
			if (escapes && text[j] === "\\") j++;
			else if (nest && text[j] === nest) depth++;
			else if (text[j] === close && --depth === 0) return j + 1;
		}
		return text.length;
	};
	if (ch === "\\") return Math.min(i + 2, text.length);
	if (ch === "'") return scan(i + 1, "'", false);
	if (ch === '"') return dquoteEnd(text, i);
	if (ch === "`") return scan(i + 1, "`", true);
	if (ch === "$" && text[i + 1] === "'") return scan(i + 2, "'", true);
	if (ch === "$" && text[i + 1] === "{") return scan(i + 2, "}", true, "{");
	return -1;
}

/** Index just past the next unescaped `"` after the one at `i`. Unclosed: the end. */
function plainDquoteEnd(text: string, i: number): number {
	for (let j = i + 1; j < text.length; j++) {
		if (text[j] === "\\") j++;
		else if (text[j] === '"') return j + 1;
	}
	return text.length;
}

/**
 * Index just past the double-quoted string that opens at `i`: a `"` in a closed `${…}` in it does not close it (`"${U-'"'}"`), as in
 * bash. A `"` in a `$(…)` or backtick still does here (callers that need those read them whole), which keeps nested ones linear.
 * Unclosed, or holding an unclosed `${` (bash finds no end there either): the end. Only `collapseExpansions` asks, for readings
 * judged beside the original text, and this keeps runs of unclosed ones (`"${"${…`) linear.
 */
function dquoteEnd(text: string, i: number): number {
	for (let j = i + 1; j < text.length; j++) {
		const c = text[j];
		if (c === "\\") j++;
		else if (c === '"') return j + 1;
		else if (c === "$" && text[j + 1] === "{") {
			const end = closedBraceEnd(text, j);
			if (end < 0) return text.length;
			j = end - 1;
		}
	}
	return text.length;
}

/**
 * Index just past the `}` closing the `${` at `i`, as bash finds it: a `}` in quotes, a backtick, `$(…)`, or `$'…'` does not close it
 * (`${X:+'}'}`), also inside double quotes (`"${U-'"'}"`); a nested `${…}` holds its own. Unclosed: the end.
 *
 * With `literals`, as dash reads a double-quoted `${…}`: its single quotes are text, and their indexes are added to `literals`.
 */
function braceEnd(text: string, i: number, literals?: number[]): number {
	if (literals) return braceScan(text, i, literals);
	if (braceEnds.text !== text) braceEnds = { text, ends: new Map() };
	return braceEnds.ends.get(i) ?? braceScan(text, i, undefined, braceEnds.ends);
}

/**
 * The ends `braceEnd` found in the last text it read, by the index of their `${`: a scan also finds the end of each `${` nested at its own
 * level (the same rules read it from there), so a run of unclosed ones (`"${"${…`) is scanned once, not once each.
 */
let braceEnds: { text: string; ends: Map<number, number> } = { text: "", ends: new Map() };

function braceScan(text: string, i: number, literals?: number[], ends?: Map<number, number>): number {
	let depth = 1;
	const open: number[] = [];
	const done = (end: number) => {
		if (ends) for (const at of [i, ...open]) ends.set(at, end);
		return end;
	};
	for (let j = i + 2; j < text.length; j++) {
		const c = text[j];
		if (c === "\\") j++;
		else if (literals && c === "'") literals.push(j);
		// A nested double-quoted string ends at its next `"`, not through `dquoteEnd`: that one calls this, and the two would rescan nested
		// unclosed ones (`"${"${…`) without end.
		else if (c === '"') j = plainDquoteEnd(text, j) - 1;
		else if (c === "`" || (!literals && (c === "'" || (c === "$" && text[j + 1] === "'")))) j = opaqueEnd(text, j) - 1;
		else if (c === "$" && text[j + 1] === "(") {
			const end = substitutionEnd(text, j + 2);
			if (end === -1) return done(text.length);
			j = end - 1;
		} else if (c === "$" && text[j + 1] === "{") {
			depth++;
			open.push(j);
			j++;
		} else if (c === "}") {
			if (--depth === 0) return done(j + 1);
			const at = open.pop();
			if (ends && at !== undefined) ends.set(at, j + 1);
		}
	}
	return done(text.length);
}

/**
 * `braceEnd` of the `${` at `i` when a `}` closes it, else -1. An unclosed one is read as before, character by character: bash finds no
 * end there and runs nothing after it, but a guard that misjudged its end would hide what follows.
 */
function closedBraceEnd(text: string, i: number): number {
	const end = braceEnd(text, i);
	return end - 1 > i + 1 && text[end - 1] === "}" ? end : -1;
}

/** The dynamic word `collapseExpansions` puts in place of a backtick or `${…}`: `tokenize` marks it `dynamic`. */
const COLLAPSED = "${_}";

/** What, glued after an expansion that begins a word, may be the start of a command name: a name character, a quote, an escape. */
const GLUED = /[A-Za-z_"'\\]/;

/** A literal path that ends in a literal name (`/scripts/x.sh`): after an expansion, the name it runs shows. */
export const LITERAL_PATH = /^\/[^$`]*[^/$`]$/;

/**
 * The text of a word after the closed backtick, `${…}`, or `$NAME` it begins with, when text follows it (`${X}m` gives `m`):
 * that word's value is partly dynamic. Undefined when the word does not begin with one, or is only one.
 */
export function leadingExpansionRest(word: string): string | undefined {
	let end = -1;
	if (word[0] === "`") end = opaqueEnd(word, 0);
	else if (word.startsWith("${")) end = braceEnd(word, 0);
	else if (word[0] === "$") end = variableEnd(word, 0);
	const closed = end > 1 && (word[0] !== "$" || word[1] !== "{" || word[end - 1] === "}") && (word[0] !== "`" || word[end - 1] === "`");
	return closed && end < word.length ? word.slice(end) : undefined;
}

/**
 * The text with each closed unquoted backtick that holds a separator, quote, or escape, and each closed `${…}` (also in double quotes)
 * that holds one or a blank, read as one dynamic word (`${_}`), what bash makes of it: `` `true; true` git push `` and
 * `${X:-a b} git push` may print nothing or a wrapper, so `git push` may run. `tokenize` splits those, so their words can be read as
 * commands, and marks the others itself: callers read this text beside the original one, never instead of it. A backtick in double
 * quotes is already one word; single quotes, `$'…'`, and escapes keep their text.
 *
 * With `detach`, the expansions a word begins with (unquoted backticks, `${…}`, `$NAME`, or a double-quoted run of them; not a
 * redirection's target) may print nothing, so the text glued after them may be the command name:
 * - `true`: they stand apart from a glued name, quote, or escape (`` `true`git push `` reads `` `true` git push ``);
 * - `"word"`: the whole word is read as one dynamic word when anything but a `/` path follows them (`$X"rm" f` reads `${_} f`), as
 *   `tokenize` joins `$X"rm"` into the one variable `$Xrm`.
 */
export function collapseExpansions(unjoined: string, detach: boolean | "word" = false): string {
	const text = joinContinuations(unjoined);
	// Chunks, not one string: a word read as one dynamic word drops what it emitted (linear time on long commands).
	const out: string[] = [];
	let dquote = false;
	// For detach: `boundary` when the next character begins a word, `target` when that word is a redirection's (`> ${X}git`), `lead`
	// while the word so far holds only expansions, from chunk `start` of `out`.
	let boundary = true;
	let target = false;
	let lead = false;
	let start = 0;
	// After an expansion that ends at `end`: the index of the last character consumed.
	const expanded = (end: number): number => {
		boundary = false;
		target = false;
		if (!lead) return end - 1;
		const next = text[end] ?? "";
		if (startsExpansion(text, end)) return end - 1;
		lead = false;
		if (detach === "word") {
			if (next === "" || WORD_END.has(next) || next === "/") return end - 1;
			out.length = start;
			out.push(COLLAPSED);
			return wordEnd(text, end) - 1;
		}
		if (!GLUED.test(next) && !(next === "$" && /['"]/.test(text[end + 1] ?? ""))) return end - 1;
		out.push(" ");
		boundary = true;
		return end - 1;
	};
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (detach && !dquote && boundary && !target && !/[\s;&|()<>]/.test(ch)) {
			lead = true;
			start = out.length;
		}
		const quoted = !dquote && (ch === "'" || (ch === "$" && text[i + 1] === "'"));
		const collapsible = (ch === "`" && !dquote) || (ch === "$" && text[i + 1] === "{");
		if (ch === "\\" || quoted || collapsible || (dquote && ch === "`")) {
			const end = ch === "$" && text[i + 1] === "{" ? braceEnd(text, i) : opaqueEnd(text, i);
			const body = text.slice(ch === "$" ? i + 2 : i + 1, end - 1);
			const splits = SPLITS_OR_QUOTES.test(ch === "$" ? body : body.replace(/[ \t]/g, ""));
			const closed = collapsible && text[end - 1] === (ch === "$" ? "}" : "`") && end - 1 > i;
			out.push(closed && splits ? COLLAPSED : text.slice(i, end));
			if (!closed || dquote) lead = boundary = target = false;
			i = closed && !dquote ? expanded(end) : end - 1;
			continue;
		}
		if (lead && ch === "$") {
			const end = variableEnd(text, i);
			if (end > 0) {
				out.push(text.slice(i, end));
				i = expanded(end);
				continue;
			}
		}
		if (lead && ch === '"') {
			const end = opaqueEnd(text, i);
			if (text[end - 1] === '"' && end - 1 > i && onlyExpansions(text.slice(i + 1, end - 1))) {
				out.push(collapseExpansions(text.slice(i, end)));
				i = expanded(end);
				continue;
			}
		}
		if (ch === '"') dquote = !dquote;
		out.push(ch);
		if (!detach) continue;
		lead = false;
		if (dquote || ch === '"') boundary = target = false;
		else if (/[<>]/.test(ch) || (ch === "&" && /[<>]/.test(text[i - 1] ?? ""))) boundary = target = true;
		else if (/[;&|()]/.test(ch)) [boundary, target] = [true, false];
		else if (/\s/.test(ch)) boundary = true;
		else boundary = target = false;
	}
	return out.join("");
}

/** Whether an unquoted backtick, `${…}`, `$NAME`, or double-quoted run of only expansions opens at `i`. */
function startsExpansion(text: string, i: number): boolean {
	if (text[i] === "`" || (text[i] === "$" && text[i + 1] === "{")) return true;
	if (text[i] === "$") return variableEnd(text, i) > 0;
	if (text[i] !== '"') return false;
	const end = opaqueEnd(text, i);
	return text[end - 1] === '"' && end - 1 > i && onlyExpansions(text.slice(i + 1, end - 1));
}

/**
 * Whether a double-quoted body holds only expansions: backticks, `${…}`, `$(…)`, `$NAME`. Scanned alone, so an unclosed `$(` stops
 * at the body's end, not the command's.
 */
function onlyExpansions(text: string): boolean {
	const to = text.length;
	let j = 0;
	while (j < to) {
		let end = -1;
		if (text[j] === "`") end = opaqueEnd(text, j);
		else if (text[j] === "$" && text[j + 1] === "{") end = braceEnd(text, j);
		else if (text[j] === "$" && text[j + 1] === "(") end = substitutionEnd(text, j + 2);
		else if (text[j] === "$") end = variableEnd(text, j);
		if (end <= j || end > to) return false;
		j = end;
	}
	return to > 0;
}

/**
 * The text with its line continuations (`\` and a newline, the `\` not itself escaped) removed, as bash's lexer removes them before it
 * reads words (`$\<newline>{X}` is `${X}`), and its `origins`: the index in `text` of each character kept. No quote or comment is
 * tracked, so it also joins what bash keeps: one in single quotes, and one that ends a comment (`true # \<newline>rm f` runs `rm f`,
 * also in a `bash -c '…'` script). Callers read the joined text beside the original one, never instead of it.
 */
function joinWithOrigins(text: string): { joined: string; origins: number[] } {
	const out: string[] = [];
	const origins: number[] = [];
	for (let i = 0; i < text.length; i++) {
		if (text[i] === "\\" && text[i + 1] === "\n") {
			i++;
			continue;
		}
		out.push(text[i]);
		origins.push(i);
		if (text[i] === "\\" && i + 1 < text.length) {
			out.push(text[++i]);
			origins.push(i);
		}
	}
	return { joined: out.join(""), origins };
}

/** The text with its line continuations removed, as bash's lexer removes them (`joinWithOrigins`): a reading beside the original. */
export function joinContinuations(text: string): string {
	return text.includes("\\\n") ? joinWithOrigins(text).joined : text;
}

/**
 * The text as dash (Debian's /bin/sh) reads it, when that differs from bash: dash reads the single quotes in a double-quoted `${…}` as
 * text, so `"${U-'}"; rm f; echo "'}"` runs `rm f` there and not in bash. Those quotes become `_` in the text as given (its line
 * continuations and heredocs kept); callers read it beside the bash one, never instead of it. The text itself when there are none.
 * A double-quoted `$(…)` or backtick is read when its own text is.
 */
export function dashReading(unjoined: string): string {
	if (!unjoined.includes("${") || !unjoined.includes("'")) return unjoined;
	const { joined: text, origins } = unjoined.includes("\\\n") ? joinWithOrigins(unjoined) : { joined: unjoined, origins: undefined };
	const literals: number[] = [];
	let dquote = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (ch === "\\") i++;
		else if (dquote) {
			if (ch === '"') dquote = false;
			else if (ch === "$" && text[i + 1] === "{") i = braceEnd(text, i, literals) - 1;
			else if (ch === "`") i = opaqueEnd(text, i) - 1;
			else if (ch === "$" && text[i + 1] === "(") {
				const end = substitutionEnd(text, i + 2);
				i = (end === -1 ? text.length : end) - 1;
			}
		} else if (ch === '"') dquote = true;
		else if (ch === "'" || ch === "`" || (ch === "$" && text[i + 1] === "'")) i = opaqueEnd(text, i) - 1;
		else if (ch === "$" && text[i + 1] === "{") i = braceEnd(text, i) - 1;
	}
	if (literals.length === 0) return unjoined;
	const chars = unjoined.split("");
	for (const at of literals) chars[origins ? origins[at] : at] = "_";
	return chars.join("");
}

/** Index just past the unquoted word that goes on at `from`. */
function wordEnd(text: string, from: number): number {
	let j = from;
	while (j < text.length && !WORD_END.has(text[j])) {
		if (text[j] === "$" && text[j + 1] === "(") {
			const end = substitutionEnd(text, j + 2);
			j = end === -1 ? text.length : end;
		} else {
			const end = opaqueEnd(text, j);
			j = end > j ? end : j + 1;
		}
	}
	return j;
}

/**
 * Blanks shell comments (a `#` that begins a word, to the end of its line), keeping offsets and newlines. A quote or a heredoc
 * marker inside a comment (`# why: it's stale`) is text, so it must not change how the lines after it are read. Best effort:
 * `classifyCommand` reads both the raw and the blanked text, so a wrong blank never hides a command.
 */
export function blankComments(command: string): string {
	return scanComments(command).blanked;
}

/** The shell comments of a command, each from its `#` to the end of its line, in order. */
export function shellComments(command: string): string[] {
	return scanComments(command).comments;
}

/**
 * The heredoc scanner finds the comments: it follows quotes, `"$(…)"` nesting, and heredoc bodies as bash does, so a quote
 * in a body (`it's`) or in a quoted substitution (`"$(echo '"')"`) hides no comment after it.
 */
function scanComments(command: string): { blanked: string; comments: string[] } {
	const ranges = heredocScan(command, true).comments;
	let out = "";
	let copied = 0;
	for (const [start, stop] of ranges) {
		out += command.slice(copied, start) + " ".repeat(stop - start);
		copied = stop;
	}
	return { blanked: out + command.slice(copied), comments: ranges.map(([start, stop]) => command.slice(start, stop)) };
}

/**
 * Blanks heredoc bodies (offsets kept), which are data, not commands (#113). Fail closed: a body is blanked only where bash
 * surely reads it as one.
 * - A `<<` counts only as an operator: not quoted, escaped, in `${…}`, a backtick, a here-string (`<<<`), or arithmetic
 *   (`$((…))`, `((…))`, `$[…]`). A `#` is never taken for a comment here; `classifyCommand`'s comment-blanked reading
 *   covers a `<<` in a comment.
 * - An unquoted delimiter's body joins a backslash-newline, so one that holds a line ending in `\` is kept.
 * - The body starts after the line's unquoted newline at the same nesting, and ends at the first line that is its delimiter
 *   (leading tabs dropped for `<<-`). No such line, or a delimiter word holding an expansion: nothing is blanked.
 * - In a `$(…)`, bash 3.2 (macOS /bin/bash) finds the `)` before it reads heredocs, so a body it would not read as balanced
 *   text is kept.
 * - An unquoted delimiter keeps the body's `$(…)` and backticks, which bash expands, so what they run is classified.
 */
export function blankHeredocs(command: string): string {
	return heredocScan(command, false).text;
}

/**
 * `comments`: a `#` that begins a word starts a comment to the end of its line, whose quotes and `<<` are text; each one's
 * `[start, end)` is returned.
 */
function heredocScan(command: string, comments: boolean): { text: string; comments: Array<[number, number]> } {
	const found: Array<[number, number]> = [];
	// The last character read ends a word piece (a quote, an escape, a letter), so a `#` here is inside a word.
	let inWord = false;
	// Open `(`: a plain group, a `$(`, or a `$(` inside double quotes (closing it goes back into the quotes).
	const frames: Array<"paren" | "sub" | "dqsub"> = [];
	let pending: Array<{ word?: HeredocWord; strip: boolean; level: number }> = [];
	let out = "";
	let copied = 0;
	let dquote = false;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		const wordStart: boolean = !inWord;
		inWord = !WORD_END.has(ch);
		if (ch === "\\") {
			// A line continuation joins the lines, so it leaves the word as it was.
			if (command[i + 1] === "\n") inWord = !wordStart;
			i++;
			continue;
		}
		if (dquote) {
			inWord = true;
			if (ch === '"') dquote = false;
			else if (ch === "`" || (ch === "$" && command[i + 1] === "{")) i = opaqueEnd(command, i) - 1;
			else if (ch === "$" && command[i + 1] === "(") {
				frames.push("dqsub");
				dquote = false;
				inWord = false;
				i++;
			}
			continue;
		}
		if (comments && ch === "#" && wordStart) {
			const eol = command.indexOf("\n", i);
			const stop = eol === -1 ? command.length : eol;
			found.push([i, stop]);
			inWord = false;
			i = stop - 1;
		} else if (ch === '"') dquote = true;
		else if (ch === "'" || ch === "`" || (ch === "$" && (command[i + 1] === "'" || command[i + 1] === "{"))) i = opaqueEnd(command, i) - 1;
		else if (ch === "$" && command[i + 1] === "[") i = bracketEnd(command, i + 2) - 1;
		else if (ch === "$" && command[i + 1] === "(") {
			frames.push("sub");
			inWord = false;
			i++;
		} else if (ch === "(") frames.push("paren");
		else if (ch === ")") {
			const frame = frames.pop();
			if (frame === "dqsub") dquote = true;
			// A substitution is a piece of its word (`$(x)#y` is one word); a group's `)` ends one.
			inWord = frame === "sub" || frame === "dqsub";
			// A heredoc whose line never ended inside its group (`$((x<<y))`) has no body.
			pending = pending.filter((heredoc) => heredoc.level <= frames.length);
		} else if (ch === "<" && command[i + 1] === "<") {
			if (command[i + 2] === "<") {
				i += 2;
				continue;
			}
			const strip = command[i + 2] === "-";
			let from = i + (strip ? 3 : 2);
			while (command[from] === " " || command[from] === "\t") from++;
			const word = heredocWord(command, from);
			pending.push({ word, strip, level: frames.length });
			inWord = word !== undefined;
			i = (word?.end ?? i + 2) - 1;
		} else if (ch === "\n" && pending.some((heredoc) => heredoc.level === frames.length)) {
			const here = pending.filter((heredoc) => heredoc.level === frames.length);
			pending = pending.filter((heredoc) => heredoc.level !== frames.length);
			const inSubstitution = frames.some((frame) => frame !== "paren");
			let start = i + 1;
			// Bodies follow one another in operator order; one that cannot be read ends the blanking for the line.
			for (const { word, strip } of here) {
				if (!word) break;
				const line = heredocEnd(command, start, word, strip);
				if (line === -1) break;
				const body = command.slice(start, line);
				if (inSubstitution && !balancedForSubstitution(body)) break;
				const stop = command.indexOf("\n", line) === -1 ? command.length : command.indexOf("\n", line);
				out += command.slice(copied, start) + (word.quoted ? " ".repeat(body.length) : blankExpandingBody(body)) + " ".repeat(stop - line);
				copied = stop;
				i = stop - 1;
				start = stop + 1;
			}
		}
	}
	return { text: out + command.slice(copied), comments: found };
}

interface HeredocWord {
	/** The delimiter, quotes removed. */
	delim: string;
	/** Any part was quoted or escaped: the body is not expanded. */
	quoted: boolean;
	end: number;
}

/** The heredoc delimiter word at `from`; undefined when it is empty or holds an expansion (`$`, a backtick). */
function heredocWord(text: string, from: number): HeredocWord | undefined {
	let delim = "";
	let quoted = false;
	let j = from;
	while (j < text.length && !WORD_END.has(text[j])) {
		const ch = text[j];
		if (ch === "$" || ch === "`") return undefined;
		if (ch === "'") {
			const close = text.indexOf("'", j + 1);
			if (close === -1) return undefined;
			delim += text.slice(j + 1, close);
			j = close + 1;
		} else if (ch === '"') {
			let k = j + 1;
			for (; k < text.length && text[k] !== '"'; k++) {
				if (text[k] === "$" || text[k] === "`") return undefined;
				if (text[k] === "\\" && "$`\"\\\n".includes(text[k + 1] ?? "")) k++;
				delim += text[k];
			}
			if (k >= text.length) return undefined;
			j = k + 1;
		} else if (ch === "\\") {
			if (j + 1 >= text.length) return undefined;
			delim += text[j + 1];
			j += 2;
		} else {
			delim += ch;
			j++;
			continue;
		}
		quoted = true;
	}
	return delim && !delim.includes("\n") ? { delim, quoted, end: j } : undefined;
}

/**
 * Index of the first line at or after `from` that is the delimiter (leading tabs dropped with `strip`), or -1. Also -1 when an
 * unquoted delimiter's body has a line ending in `\`: bash joins it with the next one, so the body may end elsewhere.
 */
function heredocEnd(text: string, from: number, word: HeredocWord, strip: boolean): number {
	for (let start = from; start <= text.length; ) {
		const eol = text.indexOf("\n", start);
		const line = text.slice(start, eol === -1 ? text.length : eol);
		if ((strip ? line.replace(/^\t+/, "") : line) === word.delim) return start;
		if (eol === -1 || (!word.quoted && line.endsWith("\\"))) return -1;
		start = eol + 1;
	}
	return -1;
}

/** Index just past the `]` closing a `$[` whose opening ends at `from` (nested `[` counted); the end if unclosed. */
function bracketEnd(text: string, from: number): number {
	let depth = 1;
	for (let j = from; j < text.length; j++) {
		if (text[j] === "[") depth++;
		else if (text[j] === "]" && --depth === 0) return j + 1;
	}
	return text.length;
}

/**
 * Whether bash 3.2, which matches a `$(…)`'s parentheses before it reads its heredocs, reads `body` as balanced text: quotes
 * closed, no `)` past its start, as many `)` as `(`. Like bash 3.2, a `#` after a blank starts a comment; a `#` after another
 * operator character, whose reading is unsure, fails when its line holds a quote or a parenthesis.
 */
function balancedForSubstitution(body: string): boolean {
	let depth = 0;
	for (let j = 0; j < body.length; j++) {
		const ch = body[j];
		if (ch === "\\") j++;
		else if (ch === "'" || ch === '"' || ch === "`") {
			let k = j + 1;
			for (; k < body.length && body[k] !== ch; k++) if (ch !== "'" && body[k] === "\\") k++;
			if (k >= body.length) return false;
			j = k;
		} else if (ch === "#" && (j === 0 || /[\s;&|()<>]/.test(body[j - 1]))) {
			const eol = body.indexOf("\n", j);
			const rest = body.slice(j, eol === -1 ? body.length : eol);
			if (!/\s/.test(body[j - 1] ?? " ") && /['"`()\\]/.test(rest)) return false;
			if (/\s/.test(body[j - 1] ?? " ")) j = eol === -1 ? body.length : eol;
		} else if (ch === "(") depth++;
		else if (ch === ")" && --depth < 0) return false;
	}
	return depth === 0;
}

/** An unquoted heredoc body as blanks, except its `$(…)`, backticks, and `${…}` holding one, which bash expands and runs. */
function blankExpandingBody(body: string): string {
	let out = "";
	for (let j = 0; j < body.length; j++) {
		const ch = body[j];
		let end = -1;
		if (ch === "\\") end = Math.min(j + 2, body.length);
		else if (ch === "`" || (ch === "$" && body[j + 1] === "{")) end = opaqueEnd(body, j);
		else if (ch === "$" && body[j + 1] === "(") {
			const close = substitutionEnd(body, j + 2);
			end = close === -1 ? body.length : close;
		}
		if (end === -1) {
			out += " ";
			continue;
		}
		const region = body.slice(j, end);
		const arithmetic = region.startsWith("$((") && arithmeticEnd(body, j + 3) === end;
		const runs = ch === "`" || (ch === "$" && /\$\(|`/.test(arithmetic || region[1] === "{" ? region.slice(2) : region));
		out += runs ? region : " ".repeat(region.length);
		j = end - 1;
	}
	return out;
}

/**
 * Index just past the `))` closing an arithmetic expression whose `((` ends at `from`, or -1. Like bash, the `)` that closes the
 * inner `(` must be followed by `)`: `$((a); (b))` is a substitution of two subshells, not arithmetic.
 */
function arithmeticEnd(text: string, from: number): number {
	let depth = 2;
	for (let j = from; j < text.length; j++) {
		if (text[j] === "(") depth++;
		else if (text[j] === ")" && --depth === 1) return text[j + 1] === ")" ? j + 2 : -1;
	}
	return -1;
}

/** Index just past the `]]` closing a `[[` whose opening ends at `from`, or -1. */
function conditionalEnd(text: string, from: number): number {
	let quote: "'" | '"' | null = null;
	for (let j = from; j < text.length; j++) {
		const ch = text[j];
		if (quote) {
			if (ch === "\\" && quote === '"') j++;
			else if (ch === quote) quote = null;
		} else if (ch === "'" || ch === '"') quote = ch;
		else if (ch === "\\") j++;
		else if (ch === "]" && text[j + 1] === "]" && /\s/.test(text[j - 1]) && (j + 2 >= text.length || /[\s;&|)]/.test(text[j + 2]))) return j + 2;
	}
	return -1;
}

/** Index just past the `)` closing a `$(` whose opening ends at `from`, or -1. */
function substitutionEnd(text: string, from: number): number {
	let depth = 1;
	let quote: "'" | '"' | null = null;
	for (let j = from; j < text.length; j++) {
		const ch = text[j];
		if (quote) {
			if (ch === "\\" && quote === '"') j++;
			else if (ch === quote) quote = null;
		} else if (ch === "'" || ch === '"') quote = ch;
		else if (ch === "\\") j++;
		// `$'…'` (with its escapes), `${…}`, and backticks may hold a `)` that does not close the substitution.
		else if (ch === "`" || (ch === "$" && (text[j + 1] === "'" || text[j + 1] === "{"))) j = opaqueEnd(text, j) - 1;
		else if (ch === "(") depth++;
		else if (ch === ")" && --depth === 0) return j + 1;
	}
	return -1;
}

/**
 * The commands bash runs from substitutions `tokenize` does not split out (#104): a backtick region, bare or in double quotes,
 * and a `$(…)` in double quotes. An unquoted `$(…)` is left to `tokenize`, which splits at its parentheses; what it holds is
 * still scanned, so a backtick or quoted substitution inside it is found. Single quotes, `$'…'`, escapes, and comments hide
 * them. Inside backticks, `\` before `` ` ``, `$`, `\` (and `"` in double quotes) is the escaped character. Unclosed: to the end.
 * Fail closed: a `#` is a comment only where it begins a word outside any `${…}`, `(…)`, `$(…)`, `((…))`, or `$[…]` (never
 * right after a `)`), and a quoted `$(…)` whose end may be hidden by a comment, a `case` pattern, or `$'…'` is also read to
 * the end of the text.
 */
export function hiddenSubstitutions(text: string): string[] {
	const found: string[] = [];
	let dquote = false;
	let inWord = false;
	// Open `${`, `(`, and `$[` regions: bash has no comments in an expansion or an arithmetic expression.
	let braces = 0;
	let parens = 0;
	let brackets = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (ch === "\\") {
			// A line continuation joins the lines, so it leaves the word as it was.
			if (text[i + 1] !== "\n") inWord = true;
			i++;
			continue;
		}
		if (ch === "`") {
			const escapable = dquote ? "`$\\\"" : "`$\\";
			let inner = "";
			let j = i + 1;
			for (; j < text.length && text[j] !== "`"; j++) {
				if (text[j] === "\\" && j + 1 < text.length && escapable.includes(text[j + 1])) j++;
				else if (text[j] === "\\" && j + 1 < text.length) inner += text[j++];
				inner += text[j];
			}
			found.push(inner);
			i = j;
			inWord = true;
			continue;
		}
		if (dquote) {
			if (ch === '"') dquote = false;
			// A `${…}` matches its braces with its own quotes, so a `"` in it does not end these (`"${U-'"'}$(rm f)"`). Each `$(…)` and
			// backtick in it runs, also in its single quotes, which bash keeps as text there (`"${U-'$(rm f)'}"`).
			else if (ch === "$" && text[i + 1] === "{" && closedBraceEnd(text, i) > 0) {
				const end = closedBraceEnd(text, i);
				for (let j = i + 2; j < end - 1; j++) {
					if (text[j] === "\\") j++;
					else if (text[j] === "$" && text[j + 1] === "(") {
						const close = substitutionEnd(text, j + 2);
						found.push(text.slice(j + 2, close === -1 ? end - 1 : close - 1));
						if (close !== -1) j = close - 1;
					} else if (text[j] === "`") {
						const close = opaqueEnd(text, j);
						found.push(text.slice(j + 1, close - 1));
						j = close - 1;
					}
				}
				i = end - 1;
			}
			// arithmeticEnd does not skip quotes or backticks as bash does: arithmetic that holds them may be a substitution.
			else if (ch === "$" && text[i + 1] === "(" && text[i + 2] === "(" && arithmeticEnd(text, i + 3) !== -1) {
				if (/['"`\\]/.test(text.slice(i + 3, arithmeticEnd(text, i + 3) - 2))) found.push(text.slice(i + 3));
			}
			// `$((…) )` is not arithmetic: bash reads it as `$( (…) )`.
			else if (ch === "$" && text[i + 1] === "(") {
				const end = substitutionEnd(text, i + 2);
				const stop = end === -1 ? text.length : end - 1;
				const inner = text.slice(i + 2, stop);
				found.push(inner);
				// substitutionEnd does not know comments or `case` patterns, whose `)` does not close it.
				if (/#|\bcase\b|\$'/.test(inner)) found.push(text.slice(i + 2));
				i = stop;
			}
			continue;
		}
		if (ch === '"') {
			dquote = true;
			inWord = true;
		} else if (ch === "'" || (ch === "$" && text[i + 1] === "'")) {
			i = opaqueEnd(text, i) - 1;
			inWord = true;
		} else if (ch === "$" && text[i + 1] === "{") {
			braces++;
			i++;
			inWord = true;
		} else if (ch === "}" && braces > 0) {
			braces--;
			inWord = true;
		} else if (ch === "$" && text[i + 1] === "[") {
			brackets++;
			i++;
			inWord = true;
		} else if (ch === "]" && brackets > 0) {
			brackets--;
			inWord = true;
		} else if (ch === "#" && !inWord && braces + parens + brackets === 0) {
			const eol = text.indexOf("\n", i);
			i = eol === -1 ? text.length : eol - 1;
		} else {
			if (ch === "(") parens++;
			else if (ch === ")" && parens > 0) parens--;
			inWord = ch === ")" || !WORD_END.has(ch);
		}
	}
	return found;
}

/** Blanks a conditional's text (newlines kept), leaving its `$( )` substitutions, which run as commands. */
function blankAroundSubstitutions(region: string): string {
	let out = "";
	let quote: "'" | '"' | null = null;
	for (let j = 0; j < region.length; j++) {
		const ch = region[j];
		if (quote) {
			if (ch === "\\" && quote === '"') {
				out += region.slice(j, j + 2).replace(/[^\n]/g, " ");
				j++;
				continue;
			}
			if (ch === quote) quote = null;
		} else if (ch === "'" || ch === '"') quote = ch;
		else if (ch === "\\") {
			out += region.slice(j, j + 2).replace(/[^\n]/g, " ");
			j++;
			continue;
		}
		if (quote !== "'" && ch === "$" && region[j + 1] === "(" && region[j + 2] !== "(") {
			const end = substitutionEnd(region, j + 2);
			if (end !== -1) {
				out += blankConditionals(region.slice(j, end));
				j = end - 1;
				continue;
			}
		}
		out += ch === "\n" ? ch : " ";
	}
	return out;
}

/**
 * `(( ))`, `$(( ))` and `[[ ]]` hold comparisons, where `>` is not a
 * redirection. Blanks them (newlines kept) so offsets and line structure
 * stay, except for the `$( )` substitutions inside, which still run.
 */
export function blankConditionals(command: string): string {
	let out = command;
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (quote) {
			if (ch === "\\" && quote === '"') i++;
			else if (ch === quote) quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === "\\") {
			i++;
			continue;
		}
		const atWordStart = i === 0 || /[\s;&|(){]/.test(command[i - 1]);
		let end = -1;
		if (ch === "$" && command.startsWith("((", i + 1)) end = arithmeticEnd(command, i + 3);
		else if (ch === "(" && command[i + 1] === "(" && (i === 0 || !/[\w$]/.test(command[i - 1]))) end = arithmeticEnd(command, i + 2);
		else if (ch === "[" && command[i + 1] === "[" && atWordStart && /\s/.test(command[i + 2] ?? "")) end = conditionalEnd(command, i + 2);
		if (end > i) {
			out = out.slice(0, i) + blankAroundSubstitutions(out.slice(i, end)) + out.slice(end);
			i = end - 1;
		}
	}
	return out;
}

const ANSI_C_SIMPLE: Readonly<Record<string, string>> = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };

/**
 * The text of a `$'…'` body as bash passes it: `\n`-style escapes, octal `\nnn` (1-3 digits), `\xHH` (1-2), `\uHHHH` (1-4),
 * `\UHHHHHHHH` (1-8), and `\cx` (a control character). An unknown escape keeps its backslash; a NUL ends the quoted text.
 * `\u`/`\U` are bash 4.2+ (bash 3.2 keeps them as text); `\c?` and `\c\\` differ between versions, but every reading of them
 * holds a control character or a backslash, so the word is never literal or scratch.
 */
function decodeAnsiC(body: string): string {
	let out = "";
	for (let i = 0; i < body.length; i++) {
		if (body[i] !== "\\" || i + 1 >= body.length) {
			out += body[i];
			continue;
		}
		const next = body[++i];
		let decoded: string | undefined = ANSI_C_SIMPLE[next];
		const digits = (pattern: RegExp, from: number) => pattern.exec(body.slice(from))?.[0] ?? "";
		if (decoded === undefined && /[0-7]/.test(next)) {
			const octal = digits(/^[0-7]{1,3}/, i);
			decoded = String.fromCharCode(Number.parseInt(octal, 8) & 0xff);
			i += octal.length - 1;
		} else if (decoded === undefined && (next === "x" || next === "u" || next === "U")) {
			const hex = digits(next === "x" ? /^[0-9a-fA-F]{1,2}/ : next === "u" ? /^[0-9a-fA-F]{1,4}/ : /^[0-9a-fA-F]{1,8}/, i + 1);
			const code = Number.parseInt(hex, 16);
			// A `\u`/`\U` NUL stays text: bash 3.2 (macOS /bin/bash) has no `\u`, so it would not end the word there.
			if (hex && code <= 0x10ffff && (code !== 0 || next === "x")) {
				decoded = String.fromCodePoint(code);
				i += hex.length;
			}
		} else if (decoded === undefined && next === "c" && i + 1 < body.length) {
			decoded = String.fromCharCode(body.charCodeAt(++i) & 0x1f);
		}
		if (decoded === "\0") break;
		out += decoded ?? `\\${next}`;
	}
	return out;
}

/**
 * Splits a command into segments of words. With `redirections`, unquoted
 * output operators (`>`, `>>`, `>|`, `>&`, `&>`, with an optional fd prefix)
 * and their target word are moved out of argv into `redirects`, and every
 * `(` or `)` is kept as the `before` of a segment, even an empty one, so the
 * scope of a subshell can be followed. An unquoted `<` ends the word before it (`f<in` is `f`, then `<in`), and the words of
 * each input redirection are listed in `inputs`.
 */
export function tokenize(command: string, options: { redirections?: boolean } = {}): Segment[] {
	const redirections = options.redirections === true;
	const segments: Segment[] = [];
	let argv: string[] = [];
	let redirects: Redirect[] = [];
	let inputs: number[] = [];
	let pendingOp: string | null = null;
	let before = "";
	let current = "";
	let inToken = false;
	// The current word started with an unquoted `<`; the next word is the file a bare input operator reads.
	let inputWord = false;
	let inputOperandNext = false;
	// Part of the current word was quoted or escaped: `'1'<in` is the file 1, not descriptor 1.
	let quotedWord = false;
	const descriptor = () => inToken && !quotedWord && /^\d+$/.test(current);
	// Each open `(`: true when it opened a substitution, whose `)` lets the interrupted command go on.
	const parens: boolean[] = [];
	let continues = false;
	// A substitution's `)` with a word right after it: that word's first token belongs to the substitution's word.
	let joinNext = false;
	let joined = false;
	// Where the last unquoted `$` was read: `$(` opens a substitution only right after one (`\\$(` does, `\$(` does not).
	let plainDollarAt = -1;
	// The paren depth of each open `case`: there, a `)` with no `(` of its own ends a pattern, not a substitution.
	const caseDepths: number[] = [];
	// The word being pushed ends at a `)`.
	let patternEnd = false;
	// The current word holds a substitution or variable, and a literal character; chars before `expansionUntil` belong to a variable.
	let expansion = false;
	let literal = false;
	let expansionUntil = -1;
	let dynamic: number[] = [];
	// A character at `at` that is not a quote's own: inside a variable or a backtick read at its start, or a literal one.
	const lit = (at: number) => {
		if (at < expansionUntil) expansion = true;
		else literal = true;
	};
	const plain = (at: number) => {
		if (at < expansionUntil) {
			expansion = true;
			return;
		}
		const end = variableEnd(command, at);
		if (end > at) {
			expansionUntil = end;
			expansion = true;
		} else literal = true;
	};
	let quote: "'" | '"' | null = null;

	const pushToken = () => {
		if (inToken) {
			if (pendingOp !== null) {
				redirects.push({ op: pendingOp, target: current });
				inputOperandNext = false;
			} else {
				if (joinNext) joined = true;
				if (redirections && !quotedWord && argv.every((word) => RESERVED_WORDS.has(word))) {
					// `case)` is a pattern; only `esac` is a keyword where a pattern may start.
					if (current === "case" && !patternEnd) caseDepths.push(parens.length);
					else if (current === "esac") caseDepths.pop();
				}
				if (inputWord || inputOperandNext) inputs.push(argv.length);
				inputOperandNext = inputWord && INPUT_OPERATOR_ONLY.test(current);
				if (expansion && !literal) dynamic.push(argv.length);
				argv.push(current);
			}
			pendingOp = null;
			joinNext = false;
		}
		current = "";
		inToken = false;
		inputWord = false;
		quotedWord = false;
		expansion = false;
		literal = false;
	};
	const pushSegment = (separator: string) => {
		pushToken();
		const scopeMarker = redirections && (before === "(" || before === ")");
		const words = dynamic.length > 0 ? { dynamic } : {};
		if (argv.length > 0 || redirects.length > 0 || scopeMarker) segments.push(redirections ? { argv, before, redirects, inputs, ...(continues ? { continues } : {}), ...(joined ? { joined } : {}), ...words } : { argv, before, redirects, ...words });
		dynamic = [];
		continues = false;
		joined = false;
		joinNext = false;
		argv = [];
		redirects = [];
		inputs = [];
		inputOperandNext = false;
		pendingOp = null;
		before = separator;
	};

	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (quote) {
			if (ch === quote) quote = null;
			else if (ch === "\\" && quote === '"' && i + 1 < command.length) {
				current += command[++i];
				lit(i);
			} else if (quote === '"' && (ch === "`" || (ch === "$" && command[i + 1] === "("))) {
				expansion = true;
				// A `$(…)` or a backtick nests its own quotes: a `"` in it (`"$(echo '"')"`) does not close this one.
				// `hiddenSubstitutions` classifies what it runs. Unclosed: to the end.
				const end = ch === "`" ? opaqueEnd(command, i) : substitutionEnd(command, i + 2);
				const stop = end === -1 ? command.length : end;
				current += command.slice(i, stop);
				i = stop - 1;
			} else if (quote === '"' && ch === "$" && command[i + 1] === "{" && closedBraceEnd(command, i) > 0) {
				// A closed `${…}` matches its braces with its own quotes, as bash reads it: a `"` in it (`"${U-'"'}"`) does not close this one.
				// A variable when it holds no blank, quote, or separator; otherwise a literal, as before (`collapseExpansions` reads those).
				const end = closedBraceEnd(command, i);
				plain(i);
				current += command.slice(i, end);
				i = end - 1;
			} else {
				current += ch;
				if (quote === '"') plain(i);
				else lit(i);
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			inToken = true;
			quotedWord = true;
			continue;
		}
		// `$'…'` (ANSI-C quoting): a backslash escapes the next character, so `\'` does not close it. Decoded as bash does (#105).
		if (ch === "$" && command[i + 1] === "'") {
			const start = i + 2;
			for (i = start; i < command.length && command[i] !== "'"; i++) {
				if (command[i] === "\\" && i + 1 < command.length) i++;
			}
			current += decodeAnsiC(command.slice(start, i));
			inToken = true;
			quotedWord = true;
			lit(start - 2);
			continue;
		}
		if (ch === "\\" && i + 1 < command.length) {
			if (command[i + 1] !== "\n") {
				current += command[i + 1];
				inToken = true;
				quotedWord = true;
				lit(i);
			}
			i++;
			continue;
		}
		if (redirections && (ch === "<" || ch === ">") && command[i + 1] === "(") {
			// A process substitution: a scope like `(`, and the command goes on after its `)`.
			parens.push(true);
			pushSegment("(");
			i++;
			continue;
		}
		if (redirections && ch === "<") {
			// An input operator ends the word before it, except a file descriptor (`0<`) or an operator being built (`<<<`).
			if (!((inToken && inputWord) || descriptor())) pushToken();
			current += ch;
			inToken = true;
			inputWord = true;
			lit(i);
			// `<&` duplicates a descriptor: its `&` is part of the operator, not a background separator.
			if (command[i + 1] === "&") current += command[++i];
			continue;
		}
		if (redirections && (ch === ">" || (ch === "&" && command[i + 1] === ">"))) {
			// A word of digits right before ">" is the file descriptor, not an argument.
			if (ch === ">" && descriptor()) {
				current = "";
				inToken = false;
				joinNext = false;
				literal = false;
				expansion = false;
			} else pushToken();
			let op = ch;
			let next = i + 1;
			if (ch === "&") {
				op += ">";
				next++;
			}
			if (command[next] === ">") {
				op += ">";
				next++;
			} else if (ch === ">" && (command[next] === "|" || command[next] === "&")) {
				op += command[next];
				next++;
			}
			pendingOp = op;
			i = next - 1;
			continue;
		}
		const two = command.slice(i, i + 2);
		if (two === "&&" || two === "||") {
			pushSegment(two);
			i++;
			continue;
		}
		if (SEPARATORS.has(ch)) {
			// `$(`: the `$` just went into the word unquoted (a quoted `"$(…)"` is read whole above).
			const opensSubstitution = ch === "(" && inToken && plainDollarAt === i - 1;
			// The word before it first: an `esac` right before `)` closes its case, a `case` right before it is a pattern.
			patternEnd = ch === ")";
			pushToken();
			patternEnd = false;
			const casePattern = ch === ")" && caseDepths.length > 0 && caseDepths[caseDepths.length - 1] === parens.length;
			const closesSubstitution = ch === ")" && !casePattern && (parens.pop() ?? false);
			if (redirections && ch === "(") parens.push(opensSubstitution);
			pushSegment(ch);
			if (redirections && closesSubstitution) {
				continues = true;
				joinNext = i + 1 < command.length && !/[\s;&|()<>]/.test(command[i + 1]);
			}
			continue;
		}
		if (ch === " " || ch === "\t") {
			pushToken();
			continue;
		}
		if (ch === "$") plainDollarAt = i;
		// An unquoted backtick splits like any text (its words may be read as commands); only a closed one holding nothing but
		// words and blanks marks its words as an expansion. Bash reads it as one piece of a word, but a backtick in a comment
		// (which `tokenize` does not know) would then hide the lines after it.
		if (ch === "`" && i >= expansionUntil) {
			const end = opaqueEnd(command, i);
			if (end - 1 > i && command[end - 1] === "`" && !SPLITS_OR_QUOTES.test(command.slice(i + 1, end - 1).replace(/[ \t]/g, ""))) expansionUntil = end;
		}
		// The `$` of an unquoted `$(` is the substitution's, not a literal character.
		if (ch === "$" && command[i + 1] === "(" && i >= expansionUntil) expansion = true;
		else plain(i);
		current += ch;
		inToken = true;
	}
	pushSegment("");
	return segments;
}

/** A file that is the shell's stdin (what a pipe, `<<<`, or a heredoc feeds it), as a normalized path: `/dev/stdin`, `/dev/fd/0`, `/proc/<pid>/fd/0`. */
const STDIN_FILE = /^\/(?:dev\/stdin|dev\/fd\/0|proc\/[^/]+\/(?:task\/[^/]+\/)?fd\/0)$/;

/**
 * An absolute path resolved as the kernel walks it, lexically: `.` and empty parts are skipped, `..` goes up, and a process's view of
 * the root directory (`/proc/self/root`, `/proc/<pid>/task/<tid>/root`) goes back to `/` (`/proc/self/root/../dev/stdin` is `/dev/stdin`).
 */
function resolvePath(path: string): string {
	const parts: string[] = [];
	for (const part of path.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") parts.pop();
		else parts.push(part);
		if (part === "root" && parts[0] === "proc" && (parts.length === 3 || (parts.length === 5 && parts[2] === "task"))) parts.length = 0;
	}
	return `/${parts.join("/")}`;
}

/** Whether a word names the shell's stdin (`//dev/stdin`, `/dev/./stdin`, `/proc/self/root/dev/stdin` too). */
export const isStdinFile = (word: string): boolean => word.startsWith("/") && STDIN_FILE.test(resolvePath(word));

/** Shell options whose value is the next word: `-o pipefail`, `-euo pipefail`, `+O extglob`, `--rcfile f`. */
export const SHELL_VALUE_OPTION = /^(?:[-+][A-Za-z]*[oO]|--(?:rcfile|init-file))$/;

/**
 * Whether the file a `source`, `.`, or shell reads its program from (the first word after its options and their values) is stdin
 * (`/dev/stdin`, `/dev/fd/0`) or a process substitution (`<(…)`, which `tokenize` leaves as a `<` that ends the segment): code that
 * no word shows.
 */
export function sourcesStdin(args: readonly string[]): boolean {
	const at = scriptFileIndex(args);
	return at < args.length && (isStdinFile(args[at]) || (args[at] === "<" && at === args.length - 1));
}

/** Where the file a `source`, `.`, or shell reads its program from stands in its arguments: the first word after its options and their values (`args.length` if none). */
export function scriptFileIndex(args: readonly string[]): number {
	for (let i = 0; i < args.length; i++) {
		// A lone `-` ends the options too.
		if (args[i] === "--" || args[i] === "-") return i + 1;
		if (SHELL_VALUE_OPTION.test(args[i])) i++;
		else if (!/^[-+]./.test(args[i])) return i;
	}
	return args.length;
}

export function basename(executable: string): string {
	const slash = executable.lastIndexOf("/");
	return slash === -1 ? executable : executable.slice(slash + 1);
}

/**
 * Strips leading reserved words, env assignments, and wrapper commands; reports whether sudo was used. With `dynamic` (a segment's
 * `dynamic`, indexes in `argv`), a word made only of substitutions or variables is stripped too when a word follows it: it may print
 * nothing or a wrapper, so the words after it may be the command (`` `true` git push ``, `$SUDO tee f`). Pass it where reading more
 * commands is the safe side (an ask, a write target), not where a match vouches for the command (a test run as evidence).
 *
 * A wrapper's options are skipped one word each. With `values`, the other reading: an option that takes a value skips that word too
 * (`sudo -u root bash`, `nice -n 5 rm`), `--` ends the options (then timeout's duration), and `env -S '<cmd> …'` runs its split words. It
 * is wrong for an option the table does not know or a malformed call, where it may take the command for a value: judge both readings
 * (`unwrapReadings`) where reading more commands is the safe side.
 */
export function unwrap(argv: string[], dynamic?: readonly number[], options: { values?: boolean } = {}): Unwrapped {
	let rest = argv;
	let privileged = false;
	let skipped = false;
	// After `env -S`, `rest` ends with argv's last `tail` words: `dynamic` indexes apply again once only those are left.
	let tail = argv.length;
	// The words before the command, as the reading sees them (`env -S`'s split words in place of its string).
	const prefix: string[] = [];
	const drop = (count: number) => {
		prefix.push(...rest.slice(0, count));
		rest = rest.slice(count);
	};
	while (rest.length > 0) {
		const head = rest[0];
		if (rest.length <= tail && rest.length > 1 && dynamic?.includes(argv.length - rest.length)) {
			drop(1);
			skipped = true;
			continue;
		}
		if (RESERVED_WORDS.has(head)) {
			drop(1);
			continue;
		}
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) {
			drop(1);
			continue;
		}
		const name = basename(head);
		if (!WRAPPERS.has(name)) break;
		if (name === "sudo" || name === "doas") privileged = true;
		drop(1);
		// Skip wrapper options and the timeout duration.
		while (rest.length > 0 && (rest[0].startsWith("-") || (name === "timeout" && /^\d/.test(rest[0])))) {
			if (!options.values) {
				drop(1);
				continue;
			}
			if (rest[0] === "--") {
				drop(1);
				if (name === "timeout" && rest.length > 0 && /^\d/.test(rest[0])) drop(1);
				break;
			}
			const split = name === "env" ? splitString(rest) : undefined;
			if (split) {
				const separate = rest[0] === "-S" || rest[0] === "--split-string";
				prefix.push(rest[0]);
				tail = Math.min(tail, rest.length - (separate ? 2 : 1));
				rest = split;
			} else drop(wrapperOptionWidth(name, rest));
		}
	}
	return { argv: rest, privileged, prefix, ...(skipped ? { dynamic: true as const } : {}) };
}

/** A segment's command behind its wrappers (`argv`), and the words before it (`prefix`): its env assignments, wrappers, and their options. */
export type Unwrapped = { argv: string[]; privileged: boolean; prefix: string[]; dynamic?: true };

/**
 * The commands a segment may run behind its wrappers: `unwrap`'s reading, and the one that skips option values when it differs
 * (`sudo -u root git push` is read as `root git push` and as `git push`). A rule that blocks or asks on what it finds judges both, so the
 * value reading only adds commands: never fewer than options read one word each.
 */
export function unwrapReadings(argv: string[], dynamic?: readonly number[]): Unwrapped[] {
	const plain = unwrap(argv, dynamic);
	const valued = unwrap(argv, dynamic, { values: true });
	const same = valued.argv.length === plain.argv.length && valued.argv.every((word, i) => word === plain.argv[i]);
	return same ? [plain] : [plain, valued];
}

function hasShortFlag(args: string[], letter: string): boolean {
	return args.some((a) => /^-[A-Za-z]+$/.test(a) && a.includes(letter));
}

function hasAny(args: string[], ...flags: string[]): boolean {
	return args.some((a) => flags.includes(a) || flags.some((f) => f.startsWith("--") && a.startsWith(`${f}=`)));
}

/**
 * True for an absolute, literal path strictly inside the system temp dir.
 * Rejects the temp dir itself, "." / ".." / empty segments, and anything the
 * shell could expand (globs, variables, substitutions, tilde).
 */
/**
 * The temp folders a delete may target without asking: `os.tmpdir()`, `/tmp`, and `/private/tmp`, as written and
 * canonical (macOS `/tmp` is `/private/tmp`). Never the root folder, the home folder, or a folder that holds it (a
 * `TMPDIR` set to the home folder must not make every delete in it silent).
 */
function scratchRoots(): { written: string[]; canonical: string[] } {
	const home = canonicalPath(homedir());
	const safe = (root: string) => root.startsWith("/") && root !== "/" && !root.split("/").some((seg) => seg === "." || seg === "..") && home !== root && !home.startsWith(`${root}/`);
	const written = [tmpdir(), "/tmp", "/private/tmp"].map((root) => root.replace(/\/+$/, "")).filter((root) => safe(root) && existsSync(root));
	return { written: [...new Set(written)], canonical: [...new Set(written.map((root) => canonicalPath(root)))].filter(safe) };
}

/**
 * A literal path strictly inside a temp root, as written and after symlinks resolve (a link under /tmp to a folder
 * elsewhere is not scratch). No glob, expansion, `.`/`..`, or empty segment; never a temp root itself.
 */
function isScratchPath(target: string): boolean {
	if (/[*?[\]{}()$`~\\!<>@+^#]/.test(target)) return false;
	const { written, canonical } = scratchRoots();
	const inside = (path: string, root: string) => {
		if (!path.startsWith(`${root}/`)) return false;
		const segments = path.slice(root.length + 1).replace(/\/$/, "").split("/");
		return segments.every((seg) => seg !== "" && seg !== "." && seg !== "..");
	};
	if (!written.some((root) => inside(target, root))) return false;
	const resolved = canonicalPath(target.replace(/\/+$/, ""));
	return canonical.some((root) => inside(resolved, root));
}

/**
 * Shell features that can change a variable, or what `mktemp` runs, without a plain `NAME=` in the text: evaluated or
 * sourced code, functions and aliases, builtins that write a named variable (`printf -v`, `read`, `mapfile`, `select`),
 * declarations and namerefs, `IFS` (word splitting) and `PATH`, arithmetic (a value read as an expression can assign a
 * name the text never spells: `$'\x64=1'` then `$((a))`), and line continuations (bash joins `d\<newline>d` into `dd`
 * before it reads names). With any of them the variable rules do not apply.
 */
const SHELL_INDIRECTION =
	/\\\r?\n|\$'|\(\(|\[\[|\blet\b|\b(?:eval|source|alias|function|declare|typeset|local|readonly|unset|export\s+-|printf|read|readarray|mapfile|select|wait|getopts|trap|enable|builtin|hash|set)\b|[A-Za-z0-9_]\s*\(\s*\)|(?:^|[;&|(){}\n]\s*)\.\s|\bIFS\b|\bPATH\+?=|\bBASH_ENV\b/;

/** Shell variables a script inherits or the shell itself sets: never trusted as a mktemp variable. */
const SHELL_VARIABLES = new Set(["PWD", "OLDPWD", "HOME", "IFS", "PATH", "CDPATH", "SHELL", "TMPDIR", "RANDOM", "SECONDS", "LINENO", "REPLY", "OPTARG", "OPTIND", "PPID", "UID", "EUID", "HOSTNAME"]);

/**
 * An identifier occurrence, not part of a longer name or an option (`cd` and `-d` are not `d`). The builtins that take a
 * variable name glued to an option (`printf -vd`, `read -ad`, `wait -pd`) are in SHELL_INDIRECTION.
 */
const nameOccurs = (text: string, name: string) => new RegExp(`(?<![A-Za-z0-9_-])${name}(?![A-Za-z0-9_])`).test(text);

/**
 * The variable a default `mktemp` (in the temp dir: no template, no `-p`/`--tmpdir=<dir>`) assigns as the command's
 * first statement (`d=$(mktemp -d) && …`, `;`, or a newline after it), when every other mention of it is a quoted read
 * (`"$d"`, `"${d}"`, `"$d/…`): no reassignment, no unquoted or `${d:=…}` expansion, no feature in SHELL_INDIRECTION.
 */
function mktempVariables(text: string): Set<string> {
	const names = new Set<string>();
	const command = withoutStrictMode(text);
	const first = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=("?)(?:\$\(\s*mktemp((?:\s+[^\s)`'"$]+)*)\s*\)|`\s*mktemp((?:\s+[^\s)`'"$]+)*)\s*`)\2[ \t]*(?:&&|;|\n)/.exec(command);
	if (!first || SHELL_INDIRECTION.test(command)) return names;
	const [assignment, name, , dollar, backtick] = first;
	if (name in process.env || SHELL_VARIABLES.has(name) || name.startsWith("BASH")) return names;
	if (!defaultMktemp((dollar ?? backtick ?? "").trim().split(/\s+/).filter(Boolean))) return names;
	const reads = new RegExp(`"\\$(?:${name}|\\{${name}\\})(?=["/])`, "g");
	if (nameOccurs(command.slice(assignment.length).replace(reads, ""), name)) return names;
	names.add(name);
	return names;
}

/** The command after a leading `set -euo pipefail` (only `-e`, `-u`, `-x`, `-o pipefail`), which changes no variable. */
function withoutStrictMode(command: string): string {
	const strict = /^\s*set(?:\s+(?:-[eux]+|-[eux]*o\s+pipefail|\+[eux]+))+[ \t]*(?:;|&&|\n)/.exec(command);
	return strict ? command.slice(strict[0].length) : command;
}

/** `mktemp` options that keep the file or folder in the temp dir: `-d`, `-q`, and `-t <prefix>` (combinable, `-dt x`); anything else may not. */
function defaultMktemp(words: string[]): boolean {
	for (let i = 0; i < words.length; i++) {
		const word = words[i];
		if (word === "--directory" || word === "--quiet" || word === "--tmpdir") continue;
		if (!/^-[dqt]+$/.test(word)) return false;
		if (word.includes("t")) {
			const prefix = words[++i];
			if (prefix === undefined || prefix.startsWith("-") || prefix.includes("/") || prefix.includes("..")) return false;
		}
	}
	return true;
}

/** What a delete may target without asking, given the command around it: a temp path, `$TMPDIR/<path>`, or a bare mktemp variable. */
interface ScratchContext {
	mktemp: ReadonlySet<string>;
	/** `$TMPDIR` as the shell will expand it: the guard's own, when every mention of it in the command is a `$TMPDIR/…` read. */
	tmpdir?: string;
}

function scratchContext(command: string): ScratchContext {
	const inherited = process.env.TMPDIR?.replace(/\/+$/, "");
	// Unquoted reads are allowed, so the value itself must not split or glob.
	const plain = inherited !== undefined && /^\/[^\s*?[\]{}$`\\'"]+$/.test(inherited);
	const body = withoutStrictMode(command);
	const changes = nameOccurs(body.replace(/\$(?:TMPDIR|\{TMPDIR\})\//g, ""), "TMPDIR") || SHELL_INDIRECTION.test(body);
	return { mktemp: mktempVariables(command), tmpdir: plain && !changes ? inherited : undefined };
}

function isScratchTarget(target: string, context: ScratchContext): boolean {
	// A bare mktemp variable only: with a path after it, an empty value (mktemp failed) would aim at `/<path>`.
	const variable = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/.exec(target);
	if (variable) return context.mktemp.has(variable[1] ?? variable[2]);
	const fromTmpdir = /^\$(?:\{TMPDIR\}|TMPDIR)\/(.+)$/.exec(target);
	if (fromTmpdir) return context.tmpdir !== undefined && isScratchPath(`${context.tmpdir}/${fromTmpdir[1]}`);
	return isScratchPath(target);
}

// Options that take a separate value, per manager, so the value is not
// mistaken for the subcommand. The same flag can differ: npm -w takes a
// workspace name, pnpm -w means --workspace-root and takes none.
const VALUE_OPTIONS: Record<string, ReadonlySet<string>> = {
	npm: new Set(["--prefix", "-w", "--workspace", "--registry", "-C"]),
	pnpm: new Set(["--filter", "-F", "-C", "--dir", "--registry"]),
	yarn: new Set(["--cwd", "--registry"]),
	bun: new Set(["--cwd", "--registry"]),
};
const JS_DEPENDENCY_SUBCOMMANDS = new Set(["install", "i", "add", "ci", "remove", "rm", "uninstall", "update", "upgrade", "up"]);

/** First argument that is not an option (or an option's value). */
function firstSubcommand(args: string[], valueOptions: ReadonlySet<string>): { sub: string | undefined; index: number } {
	for (let i = 0; i < args.length; i++) {
		if (valueOptions.has(args[i])) i++;
		else if (!args[i].startsWith("-")) return { sub: args[i], index: i };
	}
	return { sub: undefined, index: -1 };
}

function dependencyMatch(command: string): CommandMatch {
	return { kind: COMMAND_KIND.DEPENDENCY, reason: `${command} changes installed dependencies` };
}

function classifyJsPackageManager(name: string, args: string[]): CommandMatch | undefined {
	const { sub } = firstSubcommand(args, VALUE_OPTIONS[name] ?? new Set());
	if (sub === undefined) {
		// `yarn` alone installs; `yarn --version` and friends do not.
		return name === "yarn" && !hasAny(args, "--version", "-v", "--help", "-h") ? dependencyMatch("yarn install") : undefined;
	}
	return JS_DEPENDENCY_SUBCOMMANDS.has(sub) ? dependencyMatch(`${name} ${sub}`) : undefined;
}

function classifyPip(label: string, args: string[]): CommandMatch | undefined {
	return args[0] === "install" || args[0] === "uninstall" ? dependencyMatch(`${label} ${args[0]}`) : undefined;
}

function classifyRm(args: string[], viaXargs: boolean, scratch: ScratchContext): CommandMatch | undefined {
	const recursive = hasShortFlag(args, "r") || hasShortFlag(args, "R") || hasAny(args, "--recursive");
	const force = hasShortFlag(args, "f") || hasAny(args, "--force");
	if (!recursive && !force) return undefined;
	// Everything after "--" is a target, even when it starts with a dash.
	const endOfOptions = args.indexOf("--");
	const targets = args.filter((a, i) => (endOfOptions === -1 || i < endOfOptions ? !a.startsWith("-") : i > endOfOptions));
	if (recursive && targets.some((t) => CATASTROPHIC_RM_TARGETS.has(t.replace(/\/+$/, "") || "/") || CATASTROPHIC_RM_TARGETS.has(t))) {
		return { kind: COMMAND_KIND.DESTRUCTIVE, reason: `rm on a root, home, or wildcard target (${targets.join(" ")})`, hardDeny: true };
	}
	// xargs appends targets from stdin, so the visible ones are not the full list.
	if (!viaXargs && targets.length > 0 && targets.every((t) => isScratchTarget(t, scratch))) return undefined;
	return { kind: COMMAND_KIND.DESTRUCTIVE, reason: `rm ${recursive ? "recursive" : "forced"} removal` };
}

// Git subcommands that neither move HEAD to another branch nor change which
// repository a later command in the same line acts on.
const STAYS_ON_BRANCH_GIT = new Set(["add", "rm", "mv", "status", "diff", "log", "show", "apply", "fetch", "pull", "push", "commit", "stash", "tag", "blame", "ls-files", "rev-parse", "remote", "describe"]);

// Variables that point git at another repository, work tree, ref store, or index.
// GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT/KEY_n/VALUE_n and GIT_CONFIG_GLOBAL can set `core.worktree` or `core.bare` from the environment, like `-c`.
const GIT_LOCATION_ASSIGNMENT = /^(GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_INDEX_FILE|GIT_CONFIG(?:_[A-Z0-9_]+)?)=/;

/** Any word of the segment assigns a git-location variable (prefix, `env`, `export`, `declare -x`, ...). */
function setsGitLocation(rawArgv: string[]): boolean {
	return rawArgv.some((a) => GIT_LOCATION_ASSIGNMENT.test(a));
}

/** Directory or branch changes by the segment, which make a later `git commit` land somewhere the guard did not inspect. */
function changesCommitTarget(rawArgv: string[], dynamic?: readonly number[]): boolean {
	if (setsGitLocation(rawArgv)) return true;
	const { argv } = unwrap(rawArgv, dynamic);
	if (argv.length === 0) return false;
	const name = basename(argv[0]);
	const args = argv.slice(1);
	if (name === "cd" || name === "pushd" || name === "popd") return true;
	if (name === "git") {
		const index = gitSubcommand(args);
		return index === -1 || !STAYS_ON_BRANCH_GIT.has(args[index]);
	}
	if (name === "gh") return args.includes("checkout");
	if (SHELLS.has(name) || name === "eval") {
		const scriptIndex = name === "eval" ? 0 : args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
		const script = name === "eval" ? args.join(" ") : scriptIndex >= 0 ? args[scriptIndex + 1] : undefined;
		return script !== undefined && tokenize(blankHeredocs(script)).some((segment) => changesCommitTarget(segment.argv, segment.dynamic));
	}
	return false;
}

/** True when the git invocation targets another repository or work tree than the current directory's. */
function gitTargetsElsewhere(args: string[], rawArgv: string[]): boolean {
	const gitAt = rawArgv.findIndex((a) => basename(a) === "git");
	if (setsGitLocation(rawArgv.slice(0, Math.max(gitAt, 0)))) return true;
	const index = gitSubcommand(args);
	return args.slice(0, Math.max(index, 0)).some((a, i) => a === "-C" || a.startsWith("--git-dir") || a.startsWith("--work-tree") || a.startsWith("--config-env") || (a === "-c" && /^core\.(worktree|bare)\b/i.test(args[i + 1] ?? "")));
}

/** Returns the git subcommand index, skipping global options such as -C <dir>. */
function gitSubcommand(args: string[]): number {
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "-C" || a === "-c" || a === "--config-env" || a === "--git-dir" || a === "--work-tree" || a === "--namespace") {
			i++;
			continue;
		}
		if (a.startsWith("-")) continue;
		return i;
	}
	return -1;
}

/** Flags that change neither what a push sends nor where: upstream tracking, output, a dry run. */
const PLAIN_PUSH_FLAGS = new Set(["--set-upstream", "--quiet", "--verbose", "--dry-run", "--porcelain", "--progress", "--no-progress"]);

/** A word with nothing the shell or git could expand or redirect: no `$`, backtick, quote, glob, `:`, `@`, `+`, `=`, or `~`. */
const LITERAL_WORD = /^[A-Za-z0-9._/-]+$/;

/**
 * `git push [flags] [<remote> [<branch>]]` with harmless flags and literal words only, and the branch neither `main` nor `master`:
 * `{ remote, ref }` as written. Undefined for anything else (`--tags`, `--all`, `-o`, a refspec, several refs, `$R`).
 */
function plainPush(rest: string[]): { remote?: string; ref?: string } | undefined {
	const words: string[] = [];
	for (const a of rest) {
		if (!LITERAL_WORD.test(a)) return undefined;
		if (a.startsWith("--")) {
			if (!PLAIN_PUSH_FLAGS.has(a)) return undefined;
		} else if (a.startsWith("-")) {
			if (!/^-[uqvn]+$/.test(a)) return undefined;
		} else words.push(a);
	}
	if (words.length > 2) return undefined;
	const [remote, ref] = words;
	if (ref !== undefined && PROTECTED_NAMES.has(ref)) return undefined;
	return { ...(remote === undefined ? {} : { remote }), ...(ref === undefined ? {} : { ref }) };
}

/** `gh pr|issue` actions that may stand next to a plain push: they write to a PR or issue, or only read. Never an alias, an extension, `repo`, or `config`. */
const GH_BESIDE_PUSH = new Set(["create", "comment", "review", "edit", "close", "reopen", "view", "list", "status", "checks", "diff"]);

/**
 * The words before a comment. With `commentWords` (the raw reading, which keeps comments as words), a word that begins with `#`
 * starts a trailing comment (`git push … # why: …`). A quoted `#` (`'#x'`) looks the same here but is a word bash passes on; the
 * comment-blanked reading keeps it, so the two readings disagree and no grant covers the command. Without `commentWords` (the
 * blanked reading, or a command with no comment) every word counts.
 */
function beforeComment(words: readonly string[], commentWords: boolean): string[] {
	if (!commentWords) return [...words];
	const end = words.findIndex((w) => w.startsWith("#"));
	return end === -1 ? [...words] : words.slice(0, end);
}

/** A segment that may stand next to a plain push: a comment (raw reading only), a PR or issue `gh` call, or the literal `git push` itself (no wrapper, no pipe into it). */
function allowsPlainPush(rawArgv: readonly string[], before: string, commentWords: boolean): boolean {
	const argv = beforeComment(rawArgv, commentWords);
	// Outside the raw reading a `#` word is not a comment: it is a command bash runs (`'#'/../x`), so only the raw reading empties it.
	if (argv.length === 0) return true;
	if (argv[0] === "gh") {
		const { group, action = "" } = ghGroupAction(argv.slice(1));
		return (group === "pr" || group === "issue") && GH_BESIDE_PUSH.has(action);
	}
	return argv[0] === "git" && argv[1] === "push" && before !== "|" && plainPush(argv.slice(2)) !== undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// Skipping git hooks (ecc map 1 S1): its own match beside the commit or push, asked in every mode and on every branch.

/** The reason of the match a commit or push that skips git hooks adds beside its own match. */
export const HOOKS_BYPASS_REASON = "skips git hooks";
/** The reason of a `git config` call that writes or removes a key that decides which hooks git runs. */
export const HOOKS_PATH_REASON = "changes the git hooks path";
const hooksMatch = (reason: string): CommandMatch => ({ kind: COMMAND_KIND.DELIVERY, reason, alwaysConfirm: true });

/** Keys (case-insensitive) that decide which hooks git runs: the hooks folder, or an included config file that may set it. */
const HOOK_KEY = /^(core\.hookspath|include\.path|includeif\..+\.path)$/i;
/** Sections whose removal or rename drops such a key. */
const HOOK_SECTION = /^(core|include|includeif(\..*)?)$/i;
/** Variables that make a hook manager skip its hooks (husky, lefthook, pre-commit), or give git its config (a hooks path) from the environment. */
const HOOK_ENV_ASSIGNMENT = /^(?:(?:HUSKY|LEFTHOOK)=(?:0|false)$|(?:HUSKY_SKIP_HOOKS|SKIP|LEFTHOOK_EXCLUDE|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM)=)/;
/** `--no-verify` and its unambiguous prefixes (`--no-ver` is also `--no-verbose`). */
const NO_VERIFY = /^--no-veri(?:fy?)?$/;
/** `git commit` options that take the next word as their value when none is attached. `-S` and `-u` take only an attached one. */
const COMMIT_VALUE_SHORT = new Set(["m", "F", "C", "c", "t"]);
const COMMIT_VALUE_LONG = new Set(["--message", "--file", "--reuse-message", "--reedit-message", "--fixup", "--squash", "--author", "--date", "--template", "--cleanup", "--trailer", "--pathspec-from-file"]);
/** `git config` options that take the next word as their value. */
const CONFIG_VALUE_OPTIONS = new Set(["-f", "--file", "--blob", "--type", "--default", "--comment", "--value"]);
const CONFIG_SUBCOMMANDS = new Set(["get", "list", "set", "unset", "edit", "rename-section", "remove-section"]);
const CONFIG_WRITES = new Set(["--add", "--replace-all", "--unset", "--unset-all"]);
const EXPORTERS = new Set(["export", "declare", "typeset", "local", "readonly"]);

const setsHookEnv = (words: readonly string[]): boolean => words.some((word) => HOOK_ENV_ASSIGNMENT.test(word));

/** The words before the command `unwrap` found: its env assignments and wrappers (`HUSKY=0`, `env HUSKY=0`). */
const prefixOf = (rawArgv: readonly string[], argv: readonly string[]): string[] => rawArgv.slice(0, rawArgv.length - argv.length);

/** A segment that sets a hook variable for the commands after it: `export HUSKY=0`, `declare -x SKIP=x`, or a bare `HUSKY=0`. */
function exportsHookEnv(rawArgv: string[], dynamic?: readonly number[]): boolean {
	const { argv } = unwrap(rawArgv, dynamic);
	if (argv.length === 0) return setsHookEnv(rawArgv);
	return EXPORTERS.has(argv[0]) && setsHookEnv(argv.slice(1));
}

/** Adds the hook-bypass match once when `matches` hold a commit or a push: a hook variable set around them applies to them. */
function addHooksBypass(matches: CommandMatch[]): void {
	if (matches.some((m) => m.commit || m.reason === "git push") && !matches.some((m) => m.reason === HOOKS_BYPASS_REASON)) matches.push(hooksMatch(HOOKS_BYPASS_REASON));
}

/** `-c <key>=…`, `--config-env <key>=…`, or `--config-env=<key>=…` before the subcommand, for a hooks key. */
function globalHooksConfig(globals: readonly string[]): boolean {
	for (let i = 0; i < globals.length; i++) {
		const a = globals[i];
		const setting = a === "-c" || a === "--config-env" ? globals[++i] : a.startsWith("--config-env=") ? a.slice("--config-env=".length) : undefined;
		if (setting !== undefined && HOOK_KEY.test(setting.split("=")[0])) return true;
	}
	return false;
}

/** `git commit` words that skip the hooks: `--no-verify` (or a prefix), or `-n` in a short-option cluster. A value word is never a flag. */
function commitSkipsHooks(words: readonly string[]): boolean {
	for (let i = 0; i < words.length; i++) {
		const a = words[i];
		if (a === "--") return false;
		if (NO_VERIFY.test(a)) return true;
		if (a.startsWith("--")) {
			if (COMMIT_VALUE_LONG.has(a)) i++;
			continue;
		}
		if (!/^-[^-]/.test(a)) continue;
		for (let j = 1; j < a.length; j++) {
			const letter = a[j];
			if (letter === "n") return true;
			if (letter === "S" || letter === "u") break;
			if (COMMIT_VALUE_SHORT.has(letter)) {
				if (j === a.length - 1) i++;
				break;
			}
		}
	}
	return false;
}

/** A `git config` call whose name operand is a hooks key and that is not a read; or that removes or renames a section holding one. */
function configChangesHooks(rest: readonly string[]): boolean {
	const operands: string[] = [];
	const options: string[] = [];
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i];
		if (CONFIG_VALUE_OPTIONS.has(a)) i++;
		else if (a.startsWith("-")) options.push(a.split("=")[0]);
		else operands.push(a);
	}
	const sub = CONFIG_SUBCOMMANDS.has(operands[0] ?? "") ? operands.shift() : undefined;
	if (sub === "remove-section" || sub === "rename-section" || options.includes("--remove-section") || options.includes("--rename-section")) return HOOK_SECTION.test(operands[0] ?? "");
	if (sub === "get" || sub === "list" || options.some((o) => o.startsWith("--get") || o === "--list" || o === "-l")) return false;
	if (!HOOK_KEY.test(operands[0] ?? "")) return false;
	return operands.length >= 2 || sub === "set" || sub === "unset" || options.some((o) => CONFIG_WRITES.has(o));
}

/** The hooks match of one git call: a hooks path change by `git config`, or a commit or push that skips the hooks. */
function gitHooksMatch(args: string[], prefix: readonly string[], commentWords: boolean): CommandMatch | undefined {
	const index = gitSubcommand(args);
	if (index === -1) return undefined;
	const sub = args[index];
	const rest = beforeComment(args.slice(index + 1), commentWords);
	if (sub === "config") return configChangesHooks(rest) ? hooksMatch(HOOKS_PATH_REASON) : undefined;
	if (sub !== "commit" && sub !== "push") return undefined;
	const flags = sub === "commit" ? commitSkipsHooks(rest) : rest.some((a) => NO_VERIFY.test(a));
	return flags || setsHookEnv(prefix) || globalHooksConfig(args.slice(0, index)) ? hooksMatch(HOOKS_BYPASS_REASON) : undefined;
}

function classifyGit(args: string[], commentWords = false): CommandMatch | undefined {
	const index = gitSubcommand(args);
	if (index === -1) return undefined;
	const sub = args[index];
	const rest = args.slice(index + 1);
	const destructive = (reason: string): CommandMatch => ({ kind: COMMAND_KIND.DESTRUCTIVE, reason: `git ${reason}` });

	switch (sub) {
		case "reset":
			return hasAny(rest, "--hard", "--merge", "--keep") ? destructive("reset discards work") : undefined;
		case "clean":
			return (hasShortFlag(rest, "f") || hasAny(rest, "--force")) && !(hasShortFlag(rest, "n") || hasAny(rest, "--dry-run"))
				? destructive("clean deletes untracked files")
				: undefined;
		case "checkout":
			return hasAny(rest, "--", ".", "-f", "--force") ? destructive("checkout discards changes") : undefined;
		case "restore": {
			const onlyStaged = hasAny(rest, "--staged", "-S") && !hasAny(rest, "--worktree", "-W");
			return onlyStaged ? undefined : destructive("restore discards working-tree changes");
		}
		case "switch":
			return hasAny(rest, "--discard-changes", "-f", "--force") ? destructive("switch discards changes") : undefined;
		case "branch": {
			if (hasAny(rest, "-D") || (hasAny(rest, "--delete", "-d") && hasAny(rest, "--force", "-f"))) return destructive("branch force-delete");
			// One name renames the current branch, which may be main or master.
			const names = rest.filter((a) => !a.startsWith("-"));
			const renames = hasAny(rest, "--move") || hasShortFlag(rest, "m") || hasShortFlag(rest, "M");
			return renames && (names.length === 1 || names.some((n) => PROTECTED_NAMES.has(n))) ? destructive("branch rename of main, master, or the current branch") : undefined;
		}
		case "symbolic-ref": {
			// Two names write the ref (`-m` takes a message); one only reads it.
			const names = rest.filter((a, i) => !a.startsWith("-") && rest[i - 1] !== "-m");
			return hasAny(rest, "-d", "--delete") || names.length >= 2 ? destructive("symbolic-ref rewrites a ref") : undefined;
		}
		case "remote":
			return rest.find((a) => !a.startsWith("-")) === "set-head" ? destructive("remote set-head rewrites origin/HEAD") : undefined;
		case "stash":
			return rest[0] === "drop" || rest[0] === "clear" ? destructive(`stash ${rest[0]}`) : undefined;
		case "rebase":
			return destructive("rebase rewrites history");
		case "filter-branch":
		case "filter-repo":
			return destructive(`${sub} rewrites history`);
		case "reflog":
			return rest[0] === "expire" || rest[0] === "delete" ? destructive(`reflog ${rest[0]}`) : undefined;
		case "gc":
			return rest.some((a) => a.startsWith("--prune")) ? destructive("gc prune") : undefined;
		case "update-ref":
			return destructive(hasAny(rest, "-d") ? "update-ref delete" : "update-ref rewrites a ref");
		case "worktree":
			return rest[0] === "remove" && hasAny(rest, "-f", "--force") ? destructive("worktree force-remove") : undefined;
		case "push": {
			// A trailing comment's words (`# why: skip -f`) are not flags; the blanked reading still sees every real argument.
			const words = beforeComment(rest, commentWords);
			const forced = hasAny(words, "--force", "--force-with-lease", "--mirror", "--delete", "--prune") || hasShortFlag(words, "f") || hasShortFlag(words, "d");
			const forcedRefspec = words.some((a) => !a.startsWith("-") && (a.startsWith("+") || a.startsWith(":")));
			if (forced || forcedRefspec) return destructive("push rewrites or deletes remote refs");
			const push = plainPush(words);
			return { kind: COMMAND_KIND.DELIVERY, reason: "git push", alwaysConfirm: true, ...(push ? { push } : {}) };
		}
		case "subtree":
			return rest[0] === "push" ? { kind: COMMAND_KIND.DELIVERY, reason: "git subtree push", alwaysConfirm: true } : undefined;
		case "commit":
			return { kind: COMMAND_KIND.DELIVERY, reason: hasAny(rest, "--amend") ? "git commit --amend" : "git commit", commit: true };
		default:
			return undefined;
	}
}

/** gh actions that delete something on GitHub, by group. */
const GH_DELETES: Readonly<Record<string, readonly string[]>> = {
	issue: ["delete"],
	label: ["delete"],
	run: ["delete"],
	cache: ["delete"],
	gist: ["delete"],
	"ssh-key": ["delete"],
	"gpg-key": ["delete"],
	codespace: ["delete"],
	project: ["delete", "item-delete", "field-delete"],
};

/**
 * A gh write outside PRs and issues (secrets, credentials, keys, aliases, repository settings, CI workflows, gists): its reason, which
 * names the profile the dialog shows; undefined for anything else. Deletes of secrets and variables are asked here too, as changes.
 */
function ghAdminWrite(group: string | undefined, action: string, sub: string | undefined, args: readonly string[]): string | undefined {
	if ((group === "secret" || group === "variable") && ["set", "delete", "remove"].includes(action)) return `gh ${group} ${action} changes a secret or variable`;
	if (group === "repo" && action === "edit") {
		return args.some((a) => a === "--visibility" || a.startsWith("--visibility=")) ? "gh repo edit changes the visibility" : "gh repo edit changes repository settings";
	}
	if (group === "repo" && action === "rename") return "gh repo rename changes repository settings";
	if (group === "repo" && action === "deploy-key" && sub === "add") return "gh repo deploy-key add grants a key access";
	if ((group === "ssh-key" || group === "gpg-key") && action === "add") return `gh ${group} add grants a key access`;
	if (group === "repo" && action === "autolink" && sub === "create") return "gh repo autolink create changes repository settings";
	if (group === "repo" && action === "create") return "gh repo create creates a repository";
	// A token printed lands in the transcript; the rest change which credentials gh and git use.
	if (group === "auth" && ["token", "refresh", "logout", "login", "setup-git", "switch"].includes(action)) return `gh auth ${action} reveals or changes GitHub credentials`;
	// An alias can run any guarded gh command under a name the guard does not know.
	if (group === "alias" && ["set", "import"].includes(action)) return `gh alias ${action} adds a gh alias`;
	if (group === "pr" && action === "update-branch") return "gh pr update-branch pushes to a remote branch";
	if (group === "issue" && action === "transfer") return "gh issue transfer changes repository settings";
	if (group === "label" && ["create", "edit", "clone"].includes(action)) return `gh label ${action} changes repository settings`;
	if (group === "workflow" && ["run", "enable", "disable"].includes(action)) return `gh workflow ${action} runs or changes a CI workflow`;
	if (group === "run" && ["rerun", "cancel"].includes(action)) return `gh run ${action} runs or changes a CI workflow`;
	if (group === "gist" && ["create", "edit"].includes(action)) return `gh gist ${action} uploads a gist`;
	return undefined;
}

/** Past the `-R <o/r>`, `-Ro/r`, `--repo <o/r>`, `--repo=<o/r>` flags at `from`: the index of the next word. */
function skipRepoFlags(args: readonly string[], from: number): number {
	let i = from;
	while (i < args.length) {
		if (args[i] === "-R" || args[i] === "--repo") i += 2;
		else if (/^(?:-R.+|--repo=.*)$/.test(args[i])) i += 1;
		else break;
	}
	return i;
}

/** gh's own names for a group (`gh ext`, `gh cs`) and, per group, for an action (`gh pr new`, `gh gist new`). */
const GH_GROUP_ALIASES: Readonly<Record<string, string>> = { ext: "extension", extensions: "extension", cs: "codespace" };
const GH_ACTION_ALIASES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
	pr: { new: "create" },
	issue: { new: "create" },
	gist: { new: "create" },
	repo: { new: "create" },
	release: { new: "create" },
};

/**
 * The group and action of a gh command (`gh [--repo <o/r>] <group> [--repo <o/r>] <action> [<sub>]`), and `rest`: the words after the
 * group with the repo flags it starts with taken out. `--repo`/`-R` is a persistent flag gh accepts before the group or between the group
 * and the action. gh's own aliases (`gh ext`, `gh pr new`) read as the names they stand for.
 */
export function ghGroupAction(args: readonly string[]): { group: string | undefined; action: string | undefined; sub?: string; rest: string[] } {
	const start = skipRepoFlags(args, 0);
	const written = args[start];
	const group = written === undefined ? undefined : (GH_GROUP_ALIASES[written] ?? written);
	const at = skipRepoFlags(args, start + 1);
	const action = args[at] === undefined ? undefined : (GH_ACTION_ALIASES[group ?? ""]?.[args[at]] ?? args[at]);
	const sub = args.slice(at + 1).find((a) => !a.startsWith("-"));
	return { group, action, ...(sub === undefined ? {} : { sub }), rest: args.slice(start + 1) };
}

/** gh api's flags that take a value (written next to the flag or as the next word); `-i` is its only short yes/no flag. */
const GH_API_VALUE_SHORT = "HpqtfFX";
const GH_API_VALUE_LONG = new Set(["--header", "--preview", "--jq", "--template", "--raw-field", "--field", "--input", "--hostname", "--cache"]);

/**
 * `gh api`'s method as gh reads it: the last `-X`/`--method`, written `-X v`, `-Xv`, `-X=v`, `-iX v`, `--method v`, or `--method=v`.
 * Another flag's value (`-p -XGET`, `--jq --method=GET`) is skipped, as gh does.
 */
function ghApiMethod(args: readonly string[]): string | undefined {
	let method: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		const short = new RegExp(`^-i*([${GH_API_VALUE_SHORT}])(.*)$`).exec(a);
		if (short) {
			const value = short[2] ? short[2].replace(/^=/, "") : args[++i];
			if (short[1] === "X") method = value;
		} else if (a === "--method") method = args[++i];
		else if (a.startsWith("--method=")) method = a.slice("--method=".length);
		else if (GH_API_VALUE_LONG.has(a)) i++;
	}
	return method?.toUpperCase();
}

function classifyGh(args: string[]): CommandMatch | undefined {
	const { group, action = "", sub } = ghGroupAction(args);
	if (group === "repo" && (action === "delete" || action === "archive")) {
		return { kind: COMMAND_KIND.DESTRUCTIVE, reason: `gh repo ${action}` };
	}
	if (group === "repo" && action === "create" && args.includes("--push")) {
		return { kind: COMMAND_KIND.DELIVERY, reason: "gh repo create --push", alwaysConfirm: true };
	}
	if ((group === "pr" && action === "merge") || (group === "release" && ["create", "delete", "upload", "edit"].includes(action))) {
		return { kind: COMMAND_KIND.PUBLISH, reason: `gh ${group} ${action}` };
	}
	// Closing a PR with --delete-branch deletes its head branch on the remote, like `git push --delete`.
	if (group === "pr" && action === "close" && (hasAny(args, "--delete-branch") || hasShortFlag(args, "d"))) {
		return { kind: COMMAND_KIND.DESTRUCTIVE, reason: "gh pr close --delete-branch deletes the remote branch" };
	}
	const deletes = GH_DELETES[group ?? ""];
	if (deletes?.includes(action) || (group === "repo" && (action === "deploy-key" || action === "autolink") && sub === "delete")) {
		return { kind: COMMAND_KIND.DESTRUCTIVE, reason: `gh ${group} ${action}${sub === "delete" && !deletes?.includes(action) ? " delete" : ""}` };
	}
	// A forced sync hard-resets the local branch, or overwrites the fork's branch on the remote.
	if (group === "repo" && action === "sync" && hasAny(args, "--force")) return { kind: COMMAND_KIND.DESTRUCTIVE, reason: "gh repo sync --force overwrites a branch" };
	// An extension is third-party code that gh runs.
	if (group === "extension" && (action === "install" || action === "upgrade")) return { kind: COMMAND_KIND.DEPENDENCY, reason: `gh extension ${action} changes installed dependencies` };
	if (group === "release" && action === "delete-asset") return { kind: COMMAND_KIND.DESTRUCTIVE, reason: "gh release delete-asset" };
	const write = ghAdminWrite(group, action, sub, args);
	// Repository settings stay unasked in yolo, like issue writes; the rest leave the machine, run CI, or touch credentials: every mode asks.
	if (write) return { kind: COMMAND_KIND.DELIVERY, reason: write, ...(/changes repository settings$|creates a repository$/.test(write) ? {} : { alwaysConfirm: true }) };
	if ((group === "pr" || group === "issue") && ["create", "comment", "review", "edit", "close", "reopen"].includes(action)) {
		return { kind: COMMAND_KIND.DELIVERY, reason: `gh ${group} ${action}`, ...(group === "pr" && action === "create" ? { alwaysConfirm: true } : {}) };
	}
	if (group === "api") {
		const all = ghGroupAction(args).rest;
		const method = ghApiMethod(all);
		if (method === "DELETE") return { kind: COMMAND_KIND.DESTRUCTIVE, reason: "gh api DELETE" };
		// A field (`-f k=v`, `-fk=v`, `-if k=v`, `--field=k=v`) or an input file makes gh send a POST.
		const fields = all.some((a) => /^-i*[fF]/.test(a) || ["--field", "--raw-field", "--input"].some((flag) => a === flag || a.startsWith(`${flag}=`)));
		const writes = (method !== undefined && method !== "GET") || fields;
		// A POST to a repo's pulls endpoint, or the GraphQL createPullRequest mutation, opens a PR like `gh pr create`.
		const opensPr = all.some((a) => /^\/?repos\/[^/\s]+\/[^/\s]+\/pulls\/?$/.test(a)) || all.some((a) => /\bcreatePullRequest\b/.test(a));
		if (writes && opensPr && method !== "PATCH" && method !== "PUT") return { kind: COMMAND_KIND.DELIVERY, reason: "gh api opens a PR", alwaysConfirm: true };
		if (method && method !== "GET") return { kind: COMMAND_KIND.DELIVERY, reason: `gh api ${method}` };
		if (writes) return { kind: COMMAND_KIND.DELIVERY, reason: "gh api with fields (POST)" };
	}
	return undefined;
}

const SQL_PATTERNS: Array<[RegExp, string]> = [
	[/\bDROP\s+(TABLE|DATABASE|SCHEMA|VIEW|INDEX|COLLECTION)\b/i, "SQL DROP"],
	[/\bTRUNCATE\s+(TABLE\s+)?[`"\w]/i, "SQL TRUNCATE"],
	[/\bDELETE\s+FROM\s+[`"\w.]+\s*(;|$)(?![\s\S]*\bWHERE\b)/i, "SQL DELETE without WHERE"],
	[/\.dropDatabase\s*\(|\.drop\s*\(\s*\)/, "MongoDB drop"],
	[/\bFLUSH(ALL|DB)\b/i, "Redis flush"],
];

/** Classifies both readings of a segment's wrappers (`unwrapReadings`) and combines their matches (fail closed). */
function classifySegment(rawArgv: string[], before: string, scratch: ScratchContext, commentWords = false, dynamic?: readonly number[]): CommandMatch[] {
	const [plain, valued] = unwrapReadings(rawArgv, dynamic);
	const matches = classifyUnwrapped(rawArgv, plain, before, scratch, commentWords);
	if (!valued) return matches;
	const seen = new Set(matches.map(matchKey));
	// The value reading's own words (`env -S` splits a string): the rules below read the words before the command from them.
	const words = [...valued.prefix, ...valued.argv];
	return [...matches, ...classifyUnwrapped(words, valued, before, scratch, commentWords).filter((match) => !seen.has(matchKey(match)))];
}

function classifyUnwrapped(rawArgv: string[], { argv, privileged }: { argv: string[]; privileged: boolean }, before: string, scratch: ScratchContext, commentWords: boolean): CommandMatch[] {
	const matches: CommandMatch[] = [];
	if (privileged) matches.push({ kind: COMMAND_KIND.PRIVILEGED, reason: "elevated privileges (sudo)" });
	if (argv.length === 0) return matches;

	const name = basename(argv[0]);
	const args = argv.slice(1);

	if (SHELLS.has(name) || name === "eval") {
		const scriptIndex = name === "eval" ? 0 : args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
		const script = name === "eval" ? args.join(" ") : scriptIndex >= 0 ? args[scriptIndex + 1] : undefined;
		if (script) {
			const nested = classifyCommand(script);
			// A location variable set on the wrapper applies to every git call inside its script.
			if (setsGitLocation(rawArgv)) for (const match of nested) markElsewhere(match);
			// So does a hook variable (`HUSKY=0 bash -c 'git commit …'`).
			if (setsHookEnv(prefixOf(rawArgv, argv))) addHooksBypass(nested);
			matches.push(...nested);
		}
		else if (before === "|") matches.push({ kind: COMMAND_KIND.PRIVILEGED, reason: `piping into ${name} executes downloaded or generated code` });
		else if (name !== "eval" && sourcesStdin(args)) matches.push({ kind: COMMAND_KIND.PRIVILEGED, reason: `${name} reading stdin or a process substitution executes downloaded or generated code` });
		return matches;
	}
	if ((name === "source" || name === ".") && sourcesStdin(args)) {
		matches.push({ kind: COMMAND_KIND.PRIVILEGED, reason: `${name} of stdin or a process substitution executes downloaded or generated code` });
		return matches;
	}

	if (TEXT_COMMANDS.has(name)) return matches;

	let match: CommandMatch | undefined;
	let hooks: CommandMatch | undefined;
	switch (name) {
		case "rm":
			match = classifyRm(args, rawArgv.some((a) => basename(a) === "xargs"), scratch);
			break;
		case "git":
			match = classifyGit(args, commentWords);
			if (match && (match.commit || match.push) && gitTargetsElsewhere(args, rawArgv)) markElsewhere(match);
			hooks = gitHooksMatch(args, prefixOf(rawArgv, argv), commentWords);
			break;
		case "gh":
			match = classifyGh(args);
			break;
		case "find":
			if (args.includes("-delete") || args.some((a, i) => (a === "-exec" || a === "-execdir") && basename(args[i + 1] ?? "") === "rm")) {
				match = { kind: COMMAND_KIND.DESTRUCTIVE, reason: "find deletes files" };
			}
			break;
		case "shred":
		case "wipefs":
		case "truncate":
			match = { kind: COMMAND_KIND.DESTRUCTIVE, reason: `${name} destroys file contents` };
			break;
		case "dd":
			if (args.some((a) => a.startsWith("of=/dev/"))) match = { kind: COMMAND_KIND.DESTRUCTIVE, reason: "dd writes to a device", hardDeny: true };
			else if (args.some((a) => a.startsWith("of="))) match = { kind: COMMAND_KIND.DESTRUCTIVE, reason: "dd overwrites a file" };
			break;
		case "diskutil":
			if (args.some((a) => /^(erase|zero|secureErase|partitionDisk)/i.test(a))) match = { kind: COMMAND_KIND.DESTRUCTIVE, reason: "diskutil erases a disk", hardDeny: true };
			break;
		case "dropdb":
			match = { kind: COMMAND_KIND.DESTRUCTIVE, reason: "dropdb" };
			break;
		case "npm":
		case "pnpm":
		case "yarn":
		case "bun":
			if (args[0] === "publish" || args[0] === "unpublish" || (args[0] === "dist-tag" && args[1] !== "ls")) {
				match = { kind: COMMAND_KIND.PUBLISH, reason: `${name} ${args[0]}` };
			} else {
				match = classifyJsPackageManager(name, args);
			}
			break;
		case "pip":
		case "pip3":
			match = classifyPip(name, args);
			break;
		case "python":
		case "python3":
			if (args[0] === "-m" && (args[1] === "pip" || args[1] === "pip3")) match = classifyPip(`${name} -m ${args[1]}`, args.slice(2));
			break;
		case "uv":
			if (args[0] === "pip") match = classifyPip("uv pip", args.slice(1));
			else if (["add", "remove", "sync"].includes(args[0])) match = dependencyMatch(`uv ${args[0]}`);
			break;
		case "poetry":
			if (["add", "remove", "install", "update"].includes(args[0])) match = dependencyMatch(`poetry ${args[0]}`);
			break;
		case "go":
			if (args[0] === "get" || args[0] === "install") match = dependencyMatch(`go ${args[0]}`);
			break;
		case "brew":
			if (["install", "uninstall", "upgrade"].includes(args[0])) match = dependencyMatch(`brew ${args[0]}`);
			break;
		case "gem":
			if (args[0] === "install") match = dependencyMatch("gem install");
			break;
		case "cargo":
			if (args[0] === "publish" || args[0] === "yank") match = { kind: COMMAND_KIND.PUBLISH, reason: `cargo ${args[0]}` };
			else if (["add", "remove", "install"].includes(args[0])) match = dependencyMatch(`cargo ${args[0]}`);
			break;
		case "twine":
			if (args[0] === "upload") match = { kind: COMMAND_KIND.PUBLISH, reason: "twine upload" };
			break;
		case "docker":
		case "podman":
			if (args[0] === "push") match = { kind: COMMAND_KIND.PUBLISH, reason: `${name} push` };
			else if (args[0] === "system" && args[1] === "prune") match = { kind: COMMAND_KIND.DESTRUCTIVE, reason: `${name} system prune` };
			break;
		case "prisma":
			if (args[0] === "migrate" && args[1] === "reset") match = { kind: COMMAND_KIND.DESTRUCTIVE, reason: "prisma migrate reset" };
			break;
		case "rails":
		case "rake":
			if (args.some((a) => /^db:(drop|reset|purge)/.test(a))) match = { kind: COMMAND_KIND.DESTRUCTIVE, reason: `${name} ${args.find((a) => a.startsWith("db:"))}` };
			break;
		default:
			if (/^mkfs(\.|$)/.test(name)) match = { kind: COMMAND_KIND.DESTRUCTIVE, reason: "mkfs formats a filesystem", hardDeny: true };
	}
	if (match) matches.push(match);
	if (hooks) matches.push(hooks);

	const text = argv.join(" ");
	for (const [pattern, reason] of SQL_PATTERNS) {
		if (pattern.test(text)) {
			matches.push({ kind: COMMAND_KIND.DESTRUCTIVE, reason });
			break;
		}
	}
	return matches;
}

/**
 * Classifies every recognizable risky segment of a shell command. A directory or branch change earlier in the same
 * command (`cd dir && git commit`) marks a later commit as `elsewhere`.
 */
export function classifyCommand(command: string): CommandMatch[] {
	const blanked = blankComments(command);
	// Fail closed: the raw reading (comments as words) and the comment-blanked one are both judged, and their matches combined.
	// A quote or `<<` inside a comment hides later lines from the raw reading; a wrong blank would hide them from the other one.
	// Each is also read with its backticks and `${…}` collapsed to one dynamic word (`collapseExpansions`): the command after one runs.
	// A push's remote and ref are part of its key: a reading that shows another push keeps it, so the guard checks where each one lands.
	const readings: Array<[string, boolean, boolean]> = blanked === command ? [[command, false, false]] : [[command, true, false], [blanked, false, false]];
	// Also with its line continuations joined (`$\<newline>{X} git push` is `${X} git push`): beside the text as given, where a comment's
	// still ends its line.
	for (const [text, commentWords] of [...readings]) {
		const joined = joinContinuations(text);
		if (joined !== text) readings.push([joined, commentWords, false]);
	}
	// Also as dash reads it, when that differs (`dashReading`): a script may be run by `sh`. Like a collapsed reading, it leaves what a
	// substitution runs to the bash one, which reads each with its own readings (no blow-up with nesting).
	const dashed = new Set<string>();
	for (const [text, commentWords] of [...readings]) {
		const dash = dashReading(text);
		if (dash === text) continue;
		readings.push([dash, commentWords, false]);
		dashed.add(dash);
	}
	for (const [text, commentWords] of [...readings]) {
		const collapsed = collapseExpansions(blankHeredocs(text), true);
		if (collapsed !== blankHeredocs(text)) readings.push([collapsed, commentWords, true]);
	}
	// What a substitution runs is classified once per call, however many readings hold it.
	const inner = new Map<string, CommandMatch[]>();
	const [[first, firstWords], ...others] = readings;
	const matches = classifyText(first, firstWords, false, false, inner);
	const seen = new Set(matches.map(matchKey));
	for (const [text, commentWords, collapsed] of others) {
		for (const match of classifyText(text, commentWords, collapsed, collapsed || dashed.has(text), inner)) {
			if (seen.has(matchKey(match))) continue;
			seen.add(matchKey(match));
			matches.push(match);
		}
	}
	return matches;
}

const matchKey = (match: CommandMatch) => `${match.kind}\u0000${match.reason}\u0000${match.commit ? 1 : 0}\u0000${match.elsewhere ? 1 : 0}\u0000${match.push ? `push:${match.push.remote ?? ""}:${match.push.ref ?? ""}` : ""}`;

/** `commentWords`: the text still holds its comments (the raw reading), so a plain push ends at a word that begins with `#`. */
function classifyText(command: string, commentWords: boolean, collapsed = false, skipSubstitutions = collapsed, inner = new Map<string, CommandMatch[]>()): CommandMatch[] {
	const matches: CommandMatch[] = [];
	let moved = false;
	const text = blankHeredocs(command);
	const scratch = scratchContext(text);
	// A collapsed reading stands for substitutions: a push beside them is not plain.
	let pushOnly = !collapsed;
	let hookEnv = false;
	for (const segment of tokenize(text)) {
		const found = classifySegment(segment.argv, segment.before, scratch, commentWords, segment.dynamic);
		if (moved) for (const match of found) markElsewhere(match);
		// `export HUSKY=0 && git commit …`: an exported hook variable applies to every later commit or push.
		if (hookEnv) addHooksBypass(found);
		matches.push(...found);
		moved ||= changesCommitTarget(segment.argv, segment.dynamic);
		hookEnv ||= exportsHookEnv(segment.argv, segment.dynamic);
		pushOnly &&= allowsPlainPush(segment.argv, segment.before, commentWords);
	}
	// What a backtick or a quoted `$(…)` runs is a command too (#104). Its order against a move is unknown, and a push in it or beside it is not plain.
	// The collapsed reading leaves them to the original one, which reads each with its own collapsed reading (no blow-up with nesting).
	for (const substitution of skipSubstitutions ? [] : hiddenSubstitutions(text)) {
		pushOnly = false;
		if (!inner.has(substitution)) inner.set(substitution, classifyCommand(substitution));
		// A copy: the marks below belong to this reading.
		const found = structuredClone(inner.get(substitution) ?? []);
		for (const match of found) markElsewhere(match);
		// Its order against an export is unknown too: an exported hook variable anywhere in the line applies to it.
		if (hookEnv) addHooksBypass(found);
		matches.push(...found);
	}
	// Any other command beside it (a `git config`, an assignment, a wrapper, a nested shell) could change where a push lands.
	if (!pushOnly) for (const match of matches) delete match.push;
	return matches;
}

/** `dir` moved by a literal `cd`/`-C` word (`~` and `~/x` expand); undefined for a variable, glob, `-`, or other expansion. */
function moveDirectory(dir: string, word: string | undefined, home: string): string | undefined {
	const raw = word ?? "~";
	if (/[$`*?[{]/.test(raw) || raw === "-" || (raw.startsWith("~") && raw !== "~" && !raw.startsWith("~/"))) return undefined;
	return canonicalPath(resolve(dir, raw === "~" ? home : raw.startsWith("~/") ? join(home, raw.slice(2)) : raw));
}

/**
 * The directory in effect when each segment starts (canonical), or undefined
 * where it cannot be known. Only a literal `cd` that starts an `&&` chain
 * moves it; after a `cd`, a `;`, `||`, `|`, `&`, or any group makes the rest
 * unknown, since the `cd` may not have run in this shell or may have failed.
 */
export function segmentDirectories(segments: readonly Segment[], cwd: string, home: string = homedir()): Array<string | undefined> {
	const dirs: Array<string | undefined> = [];
	let dir: string | undefined = canonicalPath(cwd);
	let moved = false;
	segments.forEach((segment, index) => {
		const chained = segment.before === "" || segment.before === "&&";
		if (!chained && (moved || segment.before === "(" || segment.before === ")")) dir = undefined;
		dirs.push(dir);
		if (dir === undefined) return;
		const from = dir;
		const { argv, dynamic } = unwrap(segment.argv, segment.dynamic);
		const name = basename(argv[0] ?? "");
		// `` `x` cd /d ``: x may print nothing (the cd runs) or `echo` (it does not), so the directory after it is not known.
		if (name === "pushd" || name === "popd" || (name === "cd" && dynamic)) dir = undefined;
		if (name !== "cd" || dynamic) return;
		const words = argv.slice(1).filter((word) => word === "-" || !word.startsWith("-"));
		const next = segments[index + 1];
		const starts = chained || segment.before === ";" || segment.before === "\n";
		dir = starts && (!next || next.before === "&&") && words.length <= 1 ? moveDirectory(from, words[0], home) : undefined;
		moved = true;
	});
	return dirs;
}

/**
 * The one directory every `git commit` in the command runs in, resolved from
 * the session's `cwd`, a leading `cd <dir> &&` chain, and `git -C <dir>`; so a
 * commit through them is judged against that repository. Undefined when there
 * is no commit, when the commit is not a plain top-level `git` call, when the
 * commits land in different directories, or when anything else moves a commit
 * (a branch switch, `GIT_DIR`, `--git-dir`, `--work-tree`, a non-literal path).
 */
export function commitDirectory(command: string, cwd: string, home: string = homedir()): string | undefined {
	const total = classifyCommand(command).filter((match) => match.commit).length;
	if (total === 0) return undefined;
	const segments = tokenize(blankHeredocs(command), { redirections: true });
	const dirs = segmentDirectories(segments, cwd, home);
	let found: string | undefined;
	let count = 0;
	for (let i = 0; i < segments.length; i++) {
		const { argv } = unwrap(segments[i].argv, segments[i].dynamic);
		const name = basename(argv[0] ?? "");
		if (name === "cd") continue;
		if (changesCommitTarget(segments[i].argv, segments[i].dynamic)) return undefined;
		const args = argv.slice(1);
		const index = gitSubcommand(args);
		if (name !== "git" || args[index] !== "commit") continue;
		let dir = dirs[i];
		for (let j = 0; j < index && dir !== undefined; j++) {
			if (args[j] === "-C") dir = moveDirectory(dir, args[++j], home);
			else if (args[j].startsWith("--git-dir") || args[j].startsWith("--work-tree") || args[j].startsWith("--config-env") || (args[j] === "-c" && /^core\.(worktree|bare)\b/i.test(args[j + 1] ?? ""))) return undefined;
			else if (args[j] === "-c" || args[j] === "--namespace") j++;
		}
		if (dir === undefined || (found !== undefined && dir !== found)) return undefined;
		found = dir;
		count++;
	}
	return count === total ? found : undefined;
}
