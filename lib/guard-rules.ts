// The guard's decisions as pure functions of plain inputs, so they run in
// tests without the Pi packages that extensions/guard.ts imports. The
// extension reads the facts (paths, environment, git) and acts on the answer.

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { basename as executableName, blankComments, blankHeredocs, classifyCommand, collapseExpansions, dashReading, hiddenSubstitutions, joinContinuations, isStdinFile, leadingExpansionRest, LITERAL_PATH, scriptFileIndex, type Segment, SHELL_VALUE_OPTION, SHELLS, sourcesStdin, tokenize, unwrapReadings } from "./command-classifier.ts";
import { type BranchFacts, decideWithBranchRule } from "./commit-branch.ts";
import { isWithinSurfaces } from "./edit-surfaces.ts";
import { canonicalPath, expandHome, isInside } from "./paths.ts";
import { type Decision, isSensitivePath, type PermissionMode } from "./permission-policy.ts";
import { approvalOf, reviewOf } from "./plan-gate.ts";
import { isRepoDocsPath } from "./repo-docs.ts";
import type { BrigadevSettings } from "./runtime.ts";

export interface FileAccessInput {
	isChild: boolean;
	/** Canonical absolute path of the target. */
	absolutePath: string;
	projectRoot: string;
	/** Repo docs folder; a function is called only when a parent write lands outside the project. */
	docsDir: string | (() => string);
	/** The path commonly holds secrets. */
	sensitive: boolean;
	/** A subagent without write tools (read-only agent). */
	readOnly: boolean;
	/** Edit surfaces of a writer subagent; undefined means unrestricted. */
	surfaces: string[] | undefined;
	/** Write or edit (default); false for a read. */
	isWrite?: boolean;
	/** The path as the model wrote it, for messages (default: `absolutePath`). */
	rawPath?: string;
	/** Name of the subagent, for messages. */
	agent?: string;
	/** Canonical folders outside the project where a parent write runs without asking (system temp dir, secure-yolo folders). Subagents ignore it. */
	trustedDirs?: readonly string[];
}

/** What to do with the access once any sensitive-path question is settled. */
export type PathVerdict = { action: "allow" } | { action: "block"; reason: string } | { action: "ask"; kind: "outside"; target: string };

/** A sensitive path asks first; `then` is the verdict if the user allows it. */
export type FileAccessDecision = PathVerdict | { action: "ask"; kind: "sensitive"; then: PathVerdict };

const ALLOW: PathVerdict = { action: "allow" };
const block = (reason: string): PathVerdict => ({ action: "block", reason });

export const EVIDENCE_BLOCK =
	"Blocked by brigadev guard: the evidence log is written only by the recorder, so a recorded test result cannot be forged. Read it if you need it; run the tests to add to it.";

export const PLAN_APPROVAL_BLOCK =
	"Blocked by brigadev guard: a plan's receipts are written only by code. Only the user approves a plan, with /brigadev:ready (the Approved: line), and only a brigadev-plan-review run records its Reviewed: line. Leave those lines as they are: ask the user to run /brigadev:ready, or run the plan review.";
export const PLAN_DOCS_BASH_BLOCK =
	"Blocked by brigadev guard: feature documents are changed with edit or write, not through bash (a plan's Approved: and Reviewed: lines are written only by code).";

/** A receipt in a bash command: `Approved:` or `Reviewed:` and a fingerprint. The word alone (`grep Approved: notes.md > out`) is not one. */
const RECEIPT_TEXT = /(?:Approved|Reviewed):\s*sha256/i;

/** LF line endings, as pi's edit tool matches (`normalizeToLF`). */
const toLF = (text: string) => text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

/** pi's fuzzy-match normalization (`normalizeForFuzzyMatch`, core/tools/edit-diff): a fuzzy edit writes the whole file in this form. */
function fuzzyNormal(text: string): string {
	return text
		.normalize("NFKC")
		.split("\n")
		.map((line) => line.trimEnd())
		.join("\n")
		.replace(/[‘’‚‛]/g, "'")
		.replace(/[“”„‟]/g, '"')
		.replace(/[‐‑‒–—―−]/g, "-")
		.replace(/[  -   　]/g, " ");
}

type Edit = { oldText: string; newText: string };

/** An edit call's edits (the `edits` list, or the single-edit form); undefined when malformed. */
function editsOf(fields: { oldText?: unknown; newText?: unknown; edits?: unknown }): Edit[] | undefined {
	const raw = Array.isArray(fields.edits) ? fields.edits : fields.oldText !== undefined ? [{ oldText: fields.oldText, newText: fields.newText }] : undefined;
	if (!raw || raw.length === 0) return undefined;
	const edits: Edit[] = [];
	for (const edit of raw) {
		const { oldText, newText } = (edit ?? {}) as { oldText?: unknown; newText?: unknown };
		if (typeof oldText !== "string" || oldText === "" || typeof newText !== "string") return undefined;
		edits.push({ oldText, newText });
	}
	return edits;
}

/** `edits` applied to `text`, each oldText found exactly once and none overlapping; undefined when they cannot be. */
function applyExact(text: string, edits: Edit[]): string | undefined {
	const spans: Array<{ at: number; end: number; text: string }> = [];
	for (const { oldText, newText } of edits) {
		const at = text.indexOf(oldText);
		if (at === -1 || text.indexOf(oldText, at + 1) !== -1) return undefined;
		spans.push({ at, end: at + oldText.length, text: newText });
	}
	spans.sort((a, b) => a.at - b.at);
	for (let i = 1; i < spans.length; i += 1) if (spans[i].at < spans[i - 1].end) return undefined;
	let result = text;
	for (const span of [...spans].reverse()) result = result.slice(0, span.at) + span.text + result.slice(span.end);
	return result;
}

/**
 * The file an edit call produces from `current`, the way pi's edit tool finds its matches: exactly, then on LF line endings, then on the
 * fuzzy-normalized text (which pi then writes whole). Undefined when none applies (pi's edit fails too).
 */
function replayEdits(current: string, edits: Edit[]): string | undefined {
	const lf = toLF(current);
	const lfEdits = edits.map((edit) => ({ oldText: toLF(edit.oldText), newText: toLF(edit.newText) }));
	return (
		applyExact(current, edits) ??
		applyExact(lf, lfEdits) ??
		applyExact(
			fuzzyNormal(lf),
			lfEdits.map((edit) => ({ oldText: fuzzyNormal(edit.oldText), newText: edit.newText })),
		)
	);
}

/** True when `after` carries a header receipt (`Approved:` or `Reviewed:`) that `before` did not have as it is (new, or another fingerprint, date, or count). */
function receiptChanged(before: string | undefined, after: string): boolean {
	for (const read of [approvalOf, reviewOf] as Array<(text: string) => object | undefined>) {
		const next = read(after);
		if (!next) continue;
		const prev = before === undefined ? undefined : read(before);
		if (!prev || JSON.stringify(prev) !== JSON.stringify(next)) return true;
	}
	return false;
}

/**
 * True when a `write` or `edit` call sets or changes a plan's `Approved:` or `Reviewed:` receipt (plan-first-workflow S5, S8), judged on the file it would
 * produce from `current`: the target's text now, undefined when there is no such file, null when it exists but was not read (too large,
 * unreadable), which fails closed for an edit. A partial edit of an existing receipt counts, and so does a fuzzy edit that normalizes a
 * near-receipt into one. Keeping or removing a receipt is allowed: removing only revokes it. An edit that cannot be replayed (pi's fails
 * too) is blocked when the file or the new text names a receipt: it cannot be checked.
 */
export function writesPlanApproval(toolName: string, input: unknown, current: string | undefined | null): boolean {
	if (!input || typeof input !== "object") return false;
	const fields = input as { content?: unknown; oldText?: unknown; newText?: unknown; edits?: unknown };
	if (toolName === "write") return typeof fields.content === "string" && receiptChanged(current ?? undefined, fields.content);
	if (toolName !== "edit") return false;
	if (current === null) return true;
	const edits = editsOf(fields);
	if (!edits) return false;
	const after = current === undefined ? undefined : replayEdits(current, edits);
	if (after !== undefined) return receiptChanged(current, after);
	const namesReceipt = (text: string) => /approved|reviewed:/i.test(fuzzyNormal(text));
	return edits.some((edit) => namesReceipt(edit.newText)) || (current !== undefined && namesReceipt(current));
}

/**
 * The block for a shell command that writes into the repo docs `tasks/` folder (feature documents change through edit and write, where the
 * receipt rule applies), or writes anything while naming a receipt (`Approved:`); undefined otherwise. Textual and best effort, like the
 * evidence rule: a command that builds the path or the text at run time is not seen.
 */
export function bashWritesPlanApproval(command: string, tasksDir: string, home: string = homedir(), cwd?: string): string | undefined {
	if (bashWritesEvidence(command, [tasksDir], home, cwd)) return PLAN_DOCS_BASH_BLOCK;
	if (RECEIPT_TEXT.test(spellBlanks(command)) && shellWrites(blankHeredocs(command))) return PLAN_APPROVAL_BLOCK;
	return undefined;
}

/** Larger files are not read for the plan-receipt rule: an edit of one is blocked (fails closed). */
const RECEIPT_READ_MAX_BYTES = 64 * 1024 * 1024;

/**
 * A write target's text now, for `writesPlanApproval`: undefined when there is no such file, null when it exists but is not read (not a
 * file, too large, unreadable).
 */
export function readReceiptTarget(path: string): string | undefined | null {
	let size: number;
	try {
		const stats = statSync(path);
		if (!stats.isFile()) return null;
		size = stats.size;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
	}
	if (size > RECEIPT_READ_MAX_BYTES) return null;
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
}

/** A write or edit that lands in `<docs>/evidence/` (the folder itself or anything under it). */
function writesEvidence(input: FileAccessInput): boolean {
	if (input.isWrite === false || !/(^|[\\/])evidence([\\/]|$)/.test(input.absolutePath)) return false;
	const docsDir = typeof input.docsDir === "function" ? input.docsDir() : input.docsDir;
	return isInside(canonicalPath(join(docsDir, "evidence")), input.absolutePath);
}

function decideAfterSensitive(input: FileAccessInput): PathVerdict {
	const { isChild, absolutePath, projectRoot } = input;
	if (input.isWrite === false) return ALLOW;

	if (!isInside(projectRoot, absolutePath)) {
		// The parent's harness documents (feature documents, review ledgers) live outside the project by design.
		if (!isChild) {
			const docsDir = typeof input.docsDir === "function" ? input.docsDir() : input.docsDir;
			if (isRepoDocsPath(docsDir, absolutePath)) return ALLOW;
			if (input.trustedDirs?.some((dir) => isInside(dir, absolutePath))) return ALLOW;
		}
		if (isChild) return block(`Blocked by brigadev guard: ${input.rawPath ?? absolutePath} is outside the project root ${projectRoot}.`);
		return { action: "ask", kind: "outside", target: dirname(absolutePath) };
	}

	if (isChild) {
		if (input.readOnly) return block(`Blocked by brigadev guard: ${input.agent ?? "this agent"} is read-only.`);
		const rel = relative(projectRoot, absolutePath).split(sep).join("/");
		if (input.surfaces && !isWithinSurfaces(rel, input.surfaces)) {
			return block(`Blocked by brigadev guard: ${rel} is outside the allowed edit surfaces (${input.surfaces.join(", ")}). Stop and report status: interaction_required with the path you need.`);
		}
	}
	return ALLOW;
}

/**
 * Order: a write into the evidence log is blocked for everyone; then a
 * sensitive path (subagents blocked, the parent asked); then, for writes, the
 * parent-only docs and trusted-folder exemptions, the outside-project rule, and for a subagent
 * inside the project its read-only flag and edit surfaces.
 */
export function decideFileAccess(input: FileAccessInput): FileAccessDecision {
	// The docs folder is only resolved for a path with an `evidence` segment: resolving it runs git.
	if (writesEvidence(input)) return block(EVIDENCE_BLOCK);
	if (input.sensitive) {
		if (input.isChild) return block(`Blocked by brigadev guard: ${input.rawPath ?? input.absolutePath} may hold secrets; subagents never read or write it.`);
		return { action: "ask", kind: "sensitive", then: decideAfterSensitive(input) };
	}
	return decideAfterSensitive(input);
}

// Commands that create, change, or remove files; one of them next to an evidence path is a write.
const WRITE_COMMANDS = new Set(["tee", "cp", "mv", "rm", "ln", "dd", "truncate", "install", "touch", "sed", "awk", "gawk", "perl", "python", "python3", "node", "ruby", "rsync", "unlink", "shred", "chmod", "mkdir", "rmdir", "patch"]);

/** Spellings of an evidence directory a command can use: absolute, `~/`, `$HOME/`, `${HOME}/`, and any `.brigadev/<repo>/evidence` path. */
function evidenceReferences(evidenceDirs: readonly string[], home: string): { literals: string[]; pattern: RegExp } {
	const literals: string[] = [];
	for (const dir of evidenceDirs) {
		for (const form of [dir, canonicalPath(dir)]) {
			literals.push(form);
			if (isInside(home, form) && form !== home) {
				const rest = relative(home, form).split(sep).join("/");
				literals.push(`~/${rest}`, `$HOME/${rest}`, `\${HOME}/${rest}`);
			}
		}
	}
	return { literals, pattern: /\.brigadev\/[^\s'"]*\/?evidence(?![\w-])/ };
}

/**
 * A command that starts in `cwd` (a bg_start working directory) reaches the evidence folder by a relative word, or starts inside it.
 * `text` has its heredoc bodies blanked; when a shell reads its program from stdin, the bodies of `raw` are read too (`bash <<EOF`).
 */
function reachesEvidenceFromCwd(text: string, evidenceDirs: readonly string[], cwd: string, raw: string = text): boolean {
	const dirs = evidenceDirs.map((dir) => canonicalPath(dir));
	const inEvidence = (path: string) => dirs.some((dir) => isInside(dir, path));
	if (inEvidence(canonicalPath(cwd))) return true;
	const reaches = (unspelled: string, depth: number): boolean => {
		const part = spellBlanks(unspelled);
		// A brace word too large to read may hold a relative evidence path: fail closed, as past MAX_SUBSTITUTION_DEPTH.
		if (part.includes(UNREAD_BRACES)) return true;
		for (const segment of tokenize(part, { redirections: true })) {
			for (const word of [...segment.argv, ...segment.redirects.map((redirect) => redirect.target)]) {
				if (word !== "" && inEvidence(canonicalPath(resolve(cwd, expandHome(word))))) return true;
			}
		}
		const { inner, stdinShell, words } = innerCommands(part);
		// A shell reading stdin may run any word of the command (`echo 'rm evidence/f' | sh`).
		return [...inner, ...(stdinShell ? words : [])].some((next) => depth >= MAX_SUBSTITUTION_DEPTH || reaches(blankHeredocs(next), depth + 1));
	};
	return reaches(text, 0) || (raw !== text && innerCommands(spellBlanks(text)).stdinShell && reaches(raw, 0));
}

/** `$IFS` (`$IFS`, `${IFS}`, `${IFS%?}`): it splits a word where the text shows no blank. */
const IFS_EXPANSION = /\$(?:\{IFS[^}]*\}|IFS(?![A-Za-z0-9_]))/g;
/** A run of word characters holding a `{`: where a brace list may be. Quotes, blanks, and operators end it, as they end a bash word. */
const BRACE_WORD = /[^\s'"`()<>|&;]*\{[^\s'"`()<>|&;]*/g;
/**
 * How many words one brace word may expand to, how many characters they may hold, and how long it may be: past any it is not read, and
 * counts as a write (fail closed).
 */
const MAX_BRACE_WORDS = 1024;
const MAX_BRACE_CHARS = 64 * 1024;
const MAX_BRACE_WORD_LENGTH = 4096;

/**
 * The words bash makes of a brace word: each list (`{a,b}`, a comma at its own depth) gives one word per item, with the text around it,
 * nested and adjacent lists too (`{cp,x,{f,y}}`, `{r,x}{m,y}`). Not `${…}`, and not `{}` or `{a..b}` (no comma); an unbalanced `{` is
 * text (`{a{b,c}` is `{ab {ac`). Undefined past MAX_BRACE_WORDS words or MAX_BRACE_CHARS characters.
 */
function expandBraces(word: string, budget = { words: MAX_BRACE_WORDS, chars: MAX_BRACE_CHARS }): string[] | undefined {
	// One pass: the first list to close (innermost, leftmost) is expanded, and each of its words is read again. The order of expansion
	// changes only the order and repeats of the words, not which ones there are.
	const open: Array<{ at: number; commas: number[] }> = [];
	for (let close = 0; close < word.length; close++) {
		if (word[close] === "{") open.push({ at: close, commas: [] });
		else if (word[close] === ",") open.at(-1)?.commas.push(close);
		if (word[close] !== "}") continue;
		const list = open.pop();
		if (!list || list.commas.length === 0 || word[list.at - 1] === "$") continue;
		const { commas } = list;
		const before = word.slice(0, list.at);
		const after = word.slice(close + 1);
		const items = [list.at, ...commas].map((start, i) => word.slice(start + 1, [...commas, close][i]));
		const words: string[] = [];
		for (const item of items) {
			const expanded = expandBraces(`${before}${item}${after}`, budget);
			if (!expanded) return undefined;
			words.push(...expanded);
		}
		return words;
	}
	budget.chars -= word.length + 1;
	return --budget.words < 0 || budget.chars < 0 ? undefined : [word];
}

/** Marks a brace word too large to read: `>` makes `shellWrites` count the command as a write (fail closed, like MAX_SUBSTITUTION_DEPTH). */
const UNREAD_BRACES = " >/dev/brigadev-unread-braces ";

/**
 * The text with the blanks bash makes spelled out: `$IFS` as a blank, a brace list as its words (`rm${IFS}f` and `{rm,f}` run `rm f`).
 * Textual, also inside quotes and script strings, where a shell reading them splits the same way; it only adds words to read. A brace word
 * too large to expand becomes a redirection, so the command counts as a write.
 */
export function spellBlanks(text: string): string {
	return text.replace(IFS_EXPANSION, " ").replace(BRACE_WORD, (word) => {
		const words = word.length > MAX_BRACE_WORD_LENGTH ? undefined : expandBraces(word);
		return words ? words.join(" ") : `${word}${UNREAD_BRACES}`;
	});
}

/** How deep `shellWrites` follows substitutions and script strings inside each other; deeper ones count as a write (fail closed). */
const MAX_SUBSTITUTION_DEPTH = 4;

/**
 * A word that may hold a command line of its own: one with a blank. A bare word is read where it stands, and a redirection in a script
 * is already seen in the raw text (`2>` alone is not a script). Blanks spelled `$IFS` or by a brace list are spelled out first
 * (`spellBlanks`), and the word a `-c` flag takes is read with or without one.
 */
const SCRIPT_LIKE = /\s/;

/** Shells, which run a `-c` script or read their program from stdin. */
const SCRIPT_SHELLS = new Set([...SHELLS, "ash", "csh", "tcsh", "mksh"]);
/** Commands whose `-c` flag takes a script string: the shells, and `su`, `runuser`, `flock`, `script`. */
const DASH_C_RUNNERS = new Set([...SCRIPT_SHELLS, "su", "runuser", "flock", "script"]);
/** Commands whose arguments are a script string at a command's start: `eval "…"`, `watch '…'`. */
const ARGUMENT_RUNNERS = new Set(["eval", "watch"]);
const DASH_C = /^-[A-Za-z]*c[A-Za-z]*$/;
/** `-c`, `-lc`, or `--command` (`su`, `flock`, `script`): the next word is the script. */
const takesScript = (word: string) => DASH_C.test(word) || word === "--command";

/** The replace strings of an xargs's options (`-I {}`, `-I%`, `-J @`, `-i`, `--replace[=R]`): where each stdin item goes in the command. */
function xargsReplaceStrings(options: readonly string[]): string[] {
	const found: string[] = [];
	for (let i = 0; i < options.length; i++) {
		const option = options[i];
		const named = /^-[IJ](.*)$/.exec(option);
		if (named) {
			const value = named[1] || options[++i];
			if (value) found.push(value);
		} else if (/^-i/.test(option)) found.push(option.slice(2) || "{}");
		else if (option === "--replace") found.push("{}");
		else if (option.startsWith("--replace=")) found.push(option.slice("--replace=".length) || "{}");
	}
	return found;
}

/** Whether a sudo or doas in `argv` runs a shell of its own (`-s`, `-i`, `--shell`, `--login`) with no command: it reads stdin. */
function privilegedShell(argv: readonly string[], command: readonly string[]): boolean {
	const at = argv.findIndex((word) => executableName(word) === "sudo" || executableName(word) === "doas");
	return at >= 0 && command.length === 0 && argv.slice(at + 1).some((word) => /^-[A-Za-z]*[si][A-Za-z]*$/.test(word) || word === "--shell" || word === "--login");
}

/**
 * Whether a shell given these arguments reads an inline program from stdin (`| bash`, `bash -s`, `bash <<EOF`, `bash <<< …`): no `-c`
 * script and no script file. `sh < f` runs the file f, like `sh f`; another redirection and its target are not a script file, so
 * `bash x.sh 2> log` runs x.sh.
 */
function programFromStdin(args: readonly string[]): boolean {
	if (args.some((arg) => DASH_C.test(arg))) return false;
	if (args.includes("-s")) return true;
	for (let i = 0; i < args.length; i++) {
		const redirection = /^(\d*)(<<<|<<-?|<>|<&|>&|&>>?|>>|<|>)(.*)$/.exec(args[i]);
		if (redirection) {
			// A script file (stdin itself is no file: `sh < /dev/stdin`); a `<` with no file after it is a duplication split at its `&` (`<&3`).
			if (redirection[2] === "<" && (redirection[1] === "" || redirection[1] === "0") && (redirection[3] !== "" || i + 1 < args.length)) return isStdinFile(redirection[3] || args[i + 1]);
			if (redirection[3] === "") i++; // its target is the next word
			continue;
		}
		if (SHELL_VALUE_OPTION.test(args[i])) i++; // `-o pipefail`, `-euo pipefail`, `--rcfile f`: an option and its value
		else if (!args[i].startsWith("-") && !args[i].startsWith("+")) return false;
	}
	return true;
}

/**
 * What else a shell command string runs, read like its own words:
 * - what a substitution runs (`hiddenSubstitutions`);
 * - the script string of a `-c` flag after a shell or other `-c` runner word, anywhere in the command (`bash -c '…'`, `sudo -u root sh -c`,
 *   `find -exec sh -c`, `su u -c`, `flock f -c`), and the string of `env -S`;
 * - the arguments of `eval` and `watch` at a command's start (behind `command`, `exec`, `sudo`).
 * Textual, like WRITE_COMMANDS: every multi-word word after the flag or the runner counts.
 * `stdinShell` is set when what runs comes from stdin, which no word shows for sure: a shell at a command's start reading its program
 * (`| bash`, `bash <<EOF`, `bash <<< …`, `| sudo -u root bash`), `sudo -s`, `su` with no `-c`, or an xargs handing a `-c` runner its
 * script (`| xargs sh -c`, `xargs -I{} sh -c '{}'`). `words` are then the command's multi-word words, any of which may be that program.
 */
function innerCommands(text: string): { inner: string[]; stdinShell: boolean; words: string[] } {
	const inner = new Set(hiddenSubstitutions(text));
	const words: string[] = [];
	let stdinShell = false;
	const scripts = (list: readonly string[]) => {
		for (const word of list) if (SCRIPT_LIKE.test(word)) inner.add(word);
	};
	// Each text is also read with its backticks and `${…}` as one dynamic word: the runner after one runs (`` `a; b` eval '…' ``).
	const readings = (from: string) => [...new Set([from, collapseExpansions(from)])].flatMap((reading) => tokenize(reading));
	for (const segment of readings(text)) {
		const { argv } = segment;
		words.push(...argv.filter((word) => SCRIPT_LIKE.test(word)));
		for (const { argv: command } of unwrapReadings(argv, segment.dynamic)) {
			if (command.length > 0 && ARGUMENT_RUNNERS.has(executableName(command[0]))) scripts(command.slice(1));
		}
		for (let i = 0; i < argv.length; i++) {
			const runner = executableName(argv[i]);
			if (runner === "env") {
				const split = argv.findIndex((word, j) => j > i && /^(?:-S|--split-string)(?:=|$)|^-S./.test(word));
				if (split >= 0) inner.add(/^(?:-S|--split-string)$/.test(argv[split]) ? (argv[split + 1] ?? "") : argv[split].replace(/^(?:-S=?|--split-string=)/, ""));
				continue;
			}
			if (!DASH_C_RUNNERS.has(runner)) continue;
			const flag = argv.findIndex((word, j) => j > i && (takesScript(word) || word.startsWith("--command=")));
			if (flag === -1) continue;
			// The script word, with or without a blank (`sh -c 'rm${IFS}f'`), then any other multi-word word after it (textual).
			const at = argv[flag].startsWith("--command=") ? flag : argv[flag + 1] === "--" ? flag + 2 : flag + 1;
			const script = at === flag ? argv[flag].slice("--command=".length) : argv[at];
			if (script !== undefined) inner.add(script);
			scripts(argv.slice(flag + 1));
			// xargs hands the runner stdin items: as the script itself when none follows, or into it through a replace string.
			const xargs = argv.slice(0, i).findLastIndex((word) => executableName(word) === "xargs");
			if (xargs >= 0 && (script === undefined || xargsReplaceStrings(argv.slice(xargs + 1, i)).some((replace) => script.includes(replace)))) stdinShell = true;
			break;
		}
	}
	// Without comments, whose words would pass for a script file (`echo … | sh # note`): blanking can only find more stdin shells.
	for (const segment of readings(blankComments(text))) {
		for (const { argv: command } of unwrapReadings(segment.argv, segment.dynamic)) {
			const name = command.length > 0 ? executableName(command[0]) : "";
			if (SCRIPT_SHELLS.has(name) && (programFromStdin(command.slice(1)) || sourcesStdin(command.slice(1)))) stdinShell = true;
			// `source /dev/stdin`, `. <(…)`: the current shell runs what stdin or a process substitution prints.
			if ((name === "source" || name === ".") && sourcesStdin(command.slice(1))) stdinShell = true;
			// `su` with no `-c` runs a shell, `su -s /bin/sh` too: its commands come from stdin.
			if ((name === "su" || name === "runuser") && !command.some((word) => takesScript(word) || word.startsWith("--command="))) stdinShell = true;
			if (privilegedShell(segment.argv, command)) stdinShell = true;
		}
	}
	return { inner: [...inner], stdinShell, words };
}

/**
 * True when a command both names an evidence directory and writes: an output
 * redirection, or a file-changing command or interpreter. Reading stays
 * allowed (`cat`, `grep`, `ls`, `2>&1`). A best-effort textual rule, like the
 * rest of the command classifier: a deliberately obfuscated command (a path
 * built from variables, `cd` then a relative write) is not caught. With `cwd`
 * (where a background process starts), relative words resolve against it.
 */
export function bashWritesEvidence(command: string, evidenceDirs: readonly string[], home: string = homedir(), cwd?: string): boolean {
	const references = evidenceReferences(evidenceDirs, home);
	const text = blankHeredocs(command);
	const named = references.literals.some((literal) => command.includes(literal)) || references.pattern.test(command);
	if (!named && !(cwd !== undefined && reachesEvidenceFromCwd(text, evidenceDirs, cwd, command))) return false;
	return shellWrites(text);
}

/**
 * True when a shell command string redirects into a file or runs a command that writes files. That includes one that only a substitution
 * or a script string runs (`` echo `cp x f` ``, `"$(rm f)"`, `bash -c 'cp x f'`, `eval "rm f"`): `tokenize` keeps those in one word, so
 * they are read through `innerCommands`. A shell that reads its program from stdin counts as a write (fail closed).
 */
function shellWrites(unspelled: string, depth = 0, others = 0): boolean {
	// Also with its line continuations joined, and as dash reads it, when those differ (`joinContinuations`, `dashReading`). What another
	// reading runs gets its own other readings once more (a dash-only `sh -c` script still has its joined one), then is read as it is.
	if (others < 2) {
		const joined = joinContinuations(unspelled);
		const readings = new Set([joined, dashReading(unspelled), dashReading(joined)]);
		readings.delete(unspelled);
		for (const reading of readings) if (shellWritesIn(reading, depth, others + 1)) return true;
	}
	return shellWritesIn(unspelled, depth, others);
}

function shellWritesIn(unspelled: string, depth: number, others: number): boolean {
	const text = spellBlanks(unspelled);
	// File-descriptor duplication (`2>&1`) and `/dev/null` are not writes to a file.
	const redirected = text.replace(/\d*>&[\d-]*/g, " ").replace(/\d*>>?\s*\/dev\/null/g, " ");
	if (/&?>/.test(redirected)) return true;
	if (tokenize(text).some((segment) => segment.argv.some((word) => WRITE_COMMANDS.has(executableName(word))))) return true;
	// A command whose name is only a substitution or variable may be any write (`$CMD f`, `` `echo rm` f ``): fail closed.
	// Also with a word that begins with expansions read as one dynamic word (`$X"rm" f`, which `tokenize` joins into `$Xrm`).
	if ([...new Set([text, collapseExpansions(text), collapseExpansions(text, "word")])].some(runsDynamicCommandIn)) return true;
	const { inner, stdinShell } = innerCommands(text);
	if (stdinShell) return true;
	return inner.some((next) => depth >= MAX_SUBSTITUTION_DEPTH || shellWrites(blankHeredocs(next), depth + 1, others));
}

/**
 * Whether what a segment runs is not in its text: its command name holds only substitutions or variables (`$CMD f`, `"$(echo rm)" f`,
 * `$X` alone), or begins with one glued to more text that is no literal path (`${X}m f`, `` `a`rm f ``), also behind a wrapper
 * (`sudo $CMD f`) or a `find -exec`; an `eval` or `watch` runs such a word (`eval "$(cat)"`); or a `source` or shell runs such a script
 * file (`source "$F"`, `bash $F`). A `-c` script that is one (`sh -c "$X"`) is read as its own command.
 */
function runsDynamicCommand(segment: Segment): boolean {
	// Without the words of input redirections (`< /dev/null $CMD f`): they are not the command.
	const kept = segment.argv.map((_, k) => k).filter((k) => !segment.inputs?.includes(k));
	const argv = kept.map((k) => segment.argv[k]);
	const dynamic = kept.flatMap((k, at) => {
		const rest = leadingExpansionRest(argv[at]);
		return segment.dynamic?.includes(k) || (rest !== undefined && !LITERAL_PATH.test(rest)) ? [at] : [];
	});
	return dynamic.length > 0 && runsDynamicArgv(argv, dynamic);
}

/** `runsDynamicCommand` over a command's words and the indexes of its dynamic ones. */
function runsDynamicArgv(argv: readonly string[], dynamic: readonly number[]): boolean {
	// `find … -exec $CMD {} \;` runs it too, also behind a wrapper (`-exec env $CMD {} +`).
	for (let k = 0; k < argv.length; k++) {
		if (!/^-(?:exec|execdir|ok|okdir)$/.test(argv[k])) continue;
		const end = argv.findIndex((word, j) => j > k && (word === ";" || word === "+"));
		const stop = end === -1 ? argv.length : end;
		if (runsDynamicArgv(argv.slice(k + 1, stop), dynamic.filter((at) => at > k && at < stop).map((at) => at - k - 1))) return true;
	}
	if (dynamic.length === 0) return false;
	return unwrapReadings([...argv], dynamic).some((reading) => {
		if (reading.dynamic) return true;
		// Where the command name stands in the segment; unknown when env -S split its words.
		if (reading.prefix.length + reading.argv.length !== argv.length || reading.argv.length === 0) return false;
		const at = reading.prefix.length;
		const name = executableName(reading.argv[0]);
		if (dynamic.includes(at) || (ARGUMENT_RUNNERS.has(name) && dynamic.some((index) => index > at))) return true;
		// The script file of a `source` or a shell with no `-c`.
		const args = reading.argv.slice(1);
		const sources = name === "source" || name === "." || (SCRIPT_SHELLS.has(name) && !args.some((arg) => DASH_C.test(arg)));
		return sources && dynamic.includes(at + 1 + scriptFileIndex(args));
	});
}

/**
 * `runsDynamicCommand` over a text's segments. An unquoted `$(…)` ends its segment at its `$`: with a literal path right after its `)`
 * that ends in a literal name (`$(pwd)/scripts/x.sh`), that `$` starts a path whose name shows, not a name made only of a
 * substitution. Other text after it may complete the name (`$(echo r)m`, `$(pwd)/$X`): still dynamic.
 */
function runsDynamicCommandIn(text: string): boolean {
	const segments = tokenize(text, { redirections: true });
	return segments.some((segment, index) => {
		if (!runsDynamicCommand(segment)) return false;
		const last = segment.argv.length - 1;
		const rest = segment.argv[last] === "$" && segment.dynamic?.includes(last) ? substitutionRest(segments, index) : undefined;
		if (!rest?.joined || !LITERAL_PATH.test(rest.argv[0] ?? "")) return true;
		return runsDynamicCommand({ ...segment, dynamic: segment.dynamic?.filter((at) => at !== last) });
	});
}

/** The segment that goes on after the `)` of the substitution that opens right after segment `index`. */
function substitutionRest(segments: readonly Segment[], index: number): Segment | undefined {
	let depth = 0;
	for (const segment of segments.slice(index + 1)) {
		if (segment.before === "(") depth++;
		else if (segment.before === ")" && --depth === 0) return segment;
		if (depth <= 0) return undefined;
	}
	return undefined;
}

/** Tools that run a shell command string: `bash`, and `bg_start` (a background process, extensions/background-terminals.ts). One set of rules decides all of them. */
export const SHELL_TOOLS: readonly string[] = ["bash", "bg_start"];

/**
 * The command (and, for `bg_start`, the optional working directory as the model wrote it) a shell tool call runs, or
 * undefined for any other tool. A command that is not a string counts as empty, so the rules never see a non-string.
 */
export function shellCallOf(toolName: string, input: unknown): { command: string; cwd?: string } | undefined {
	if (!SHELL_TOOLS.includes(toolName)) return undefined;
	const fields = (input && typeof input === "object" ? input : {}) as { command?: unknown; cwd?: unknown };
	const command = typeof fields.command === "string" ? fields.command : "";
	if (toolName !== "bg_start") return { command };
	return typeof fields.cwd === "string" && fields.cwd.trim() !== "" ? { command, cwd: fields.cwd } : { command };
}

/** The tool that runs a test command through the shell (extensions/check.ts); the guard decides its command like bash. */
export const CHECK_TOOL = "check";

/**
 * Paths a shell command string names that commonly hold secrets (`cat ~/.ssh/id_rsa`, a `.env` focus, `< .env`), canonical,
 * resolved against `cwd` (`~`, `$HOME`, and `${HOME}` expand). Textual and conservative: any word that looks like such a path counts.
 */
export function sensitiveWords(command: string, cwd: string, home: string = homedir()): Array<{ word: string; absolute: string }> {
	const found: Array<{ word: string; absolute: string }> = [];
	for (const word of command.split(/[\s'"`<>=;|&(){}]+/)) {
		if (word === "") continue;
		const expanded = word.replace(/^\$\{?HOME\}?(?=\/|$)/, home).replace(/^~(?=\/|$)/, home);
		const absolute = canonicalPath(resolve(cwd, expanded));
		if (isSensitivePath(absolute) || isSensitivePath(`${absolute}/`)) found.push({ word, absolute });
	}
	return found;
}

export interface BashDecisionInput {
	command: string;
	mode: PermissionMode;
	isChild: boolean;
	/** The session's working directory, where the command runs. */
	cwd: string;
	/** Reads branch facts of the repository at a directory; called only for a plain `git commit`. */
	readFacts: (cwd: string) => Promise<BranchFacts>;
	/** `cwd` is in another repository than the session's: a commit counts as run elsewhere, like `cd <cwd> && git commit`. */
	elsewhere?: boolean;
}

/** Classifies the command and applies the permission rules, with the feature-branch commit rule reading facts at the session cwd. */
export function decideBashCommand(input: BashDecisionInput): Promise<Decision> {
	const matches = classifyCommand(input.command);
	if (input.elsewhere) for (const match of matches) if (match.commit) match.elsewhere = true;
	return decideWithBranchRule(matches, input.mode, input.isChild, () => input.readFacts(input.cwd));
}

// ---- Trusted folders outside the project: the system temp dir and the secure-yolo folders ----
// A parent `write`/`edit` there runs without asking (subagents stay blocked). The list lives in brigadev.json (`secureYoloDirs`).

/** The system temp directories that exist (canonical); `/private/tmp` is macOS only. */
export function tempRoots(): string[] {
	return [...new Set([tmpdir(), "/tmp", "/private/tmp"].filter((root) => existsSync(root)).map((root) => canonicalPath(root)))];
}

/**
 * The system temp roots minus the root folder, the home folder, and its ancestors (a `TMPDIR` set to the home folder would
 * otherwise make every write in it silent). Other overlaps (an agent folder kept under /tmp) are the user's setup: /tmp is
 * writable by every local process anyway.
 */
export function trustedTempRoots(roots: readonly string[], home: string): string[] {
	const canonicalHome = canonicalPath(home);
	return roots.filter((root) => root !== "/" && !isInside(root, canonicalHome));
}

// `.git/config` and everything under `.git/hooks`, in any repository: code that runs later, so never trusted folder content.
const GIT_CONFIG_OR_HOOKS = /(^|\/)\.git\/(config|config\.worktree|hooks(\/|$))/;

/** True for a git config or hook file: a secure-yolo or temp folder that holds repositories must not let the parent plant code there without asking. */
export function isGitConfigOrHooksPath(absolute: string): boolean {
	return GIT_CONFIG_OR_HOOKS.test(canonicalPath(absolute).replace(/\\/g, "/"));
}

/** Facts that decide which paths are protected, whatever the permission mode. */
export interface ProtectedPathContext {
	home: string;
	/** Pi's agent folder (`~/.pi/agent` unless relocated); it holds brigadev.json. */
	agentDir: string;
	/** The installed harness (this package's root). */
	installRoot: string;
	projectRoot: string;
}

const PROTECTED_HOME_FOLDERS = [".pi", ".ssh", ".aws", ".docker", ".gnupg", ".kube", join(".config", "git"), join(".config", "gh"), join(".config", "fish")];
const PROTECTED_HOME_FILES = [".gitconfig", ".netrc", ".npmrc", ".git-credentials", ".bashrc", ".bash_profile", ".bash_login", ".bash_logout", ".profile", ".zshrc", ".zshenv", ".zprofile", ".zlogin", ".zlogout"];

/**
 * A path as a case-insensitive disk compares it, on every platform: macOS and Windows ignore letter case by default (`~/.PI/agent`
 * is `~/.pi/agent` there), and macOS folds Unicode case too (`/Uſers`, with a long s, is `/Users`). NFKC maps those compatibility
 * letters to their plain form before lowercasing. On a case-sensitive disk a variant only costs a question or a refusal.
 */
export function foldPath(path: string): string {
	return path.normalize("NFKC").toLowerCase().normalize("NFKC");
}

/**
 * True for a path a parent write must always ask about, even under the system temp dir or a secure-yolo folder: the agent folder
 * (brigadev.json holds the trusted folders and the default mode), `~/.pi`, the installed harness (unless it is the project),
 * the home git, gh, fish and credential folders, `~/.gitconfig`, shell startup files, and `.git` config and hooks.
 */
export function isProtectedPath(absolute: string, ctx: ProtectedPathContext): boolean {
	const lower = (path: string) => foldPath(canonicalPath(path));
	const path = lower(absolute);
	const home = lower(ctx.home);
	const folders = [lower(ctx.agentDir), ...PROTECTED_HOME_FOLDERS.map((folder) => join(home, folder.toLowerCase()))];
	// A session working on the harness itself edits its own checkout: that is the project, not an installed copy.
	const installRoot = lower(ctx.installRoot);
	if (!isInside(installRoot, lower(ctx.projectRoot))) folders.push(installRoot);
	if (folders.some((folder) => isInside(folder, path))) return true;
	if (PROTECTED_HOME_FILES.some((name) => path === join(home, name.toLowerCase()))) return true;
	return isGitConfigOrHooksPath(path);
}

/** Folders a secure-yolo folder must not overlap with. */
export interface SecureDirGuard {
	home: string;
	/** Pi's agent folder: it holds brigadev.json, where this list lives. */
	agentDir: string;
	/** More folders a silent write must never reach: the harness docs home (every repo's evidence log), the install root. */
	protectedDirs?: readonly string[];
}

// Folders in the home directory that hold credentials or tool config.
const HOME_SECRET_FOLDERS = [".ssh", ".aws", ".docker", ".gnupg", ".kube", join(".config", "gh"), join(".config", "git"), join(".config", "fish")];

const fold = foldPath;
// Disks that ignore letter case by default: the sensitive-name patterns see the folded path only there (`~/.SSH` is `~/.ssh` on macOS, not on Linux).
const caseInsensitiveDisk = process.platform === "darwin" || process.platform === "win32";
const overlaps = (a: string, b: string) => isInside(fold(a), fold(b)) || isInside(fold(b), fold(a));

export type SecureDirCheck = { ok: true; path: string } | { ok: false; reason: string };

/**
 * A folder may become a secure-yolo folder when it is absolute (or `~/…`), not the root, not the home folder or
 * one of its ancestors, does not overlap the agent folder (a folder inside it, or one holding it, would let a write
 * change this very list), a credential folder of the home directory, or `protectedDirs`, and does not commonly hold secrets.
 */
export function checkSecureDir(raw: string, guard: SecureDirGuard): SecureDirCheck {
	const trimmed = raw.trim();
	if (trimmed === "") return { ok: false, reason: "no folder given" };
	const expanded = expandHome(trimmed);
	if (!isAbsolute(expanded)) return { ok: false, reason: `${trimmed} is not absolute (use /… or ~/…)` };
	const path = canonicalPath(expanded);
	const home = canonicalPath(guard.home);
	const agent = canonicalPath(guard.agentDir);
	if (path === "/" || isInside(fold(path), fold(home))) return { ok: false, reason: `${path} is the root, your home folder, or holds it: too broad` };
	if (overlaps(path, agent)) return { ok: false, reason: `${path} overlaps the agent settings folder ${agent}` };
	const secret = HOME_SECRET_FOLDERS.map((rel) => join(home, rel)).find((dir) => overlaps(path, dir));
	if (secret || isSensitivePath(`${caseInsensitiveDisk ? fold(path) : path}/`)) return { ok: false, reason: `${path} is, holds, or sits in a folder that holds credentials (${secret ?? path})` };
	const guarded = (guard.protectedDirs ?? []).map((dir) => canonicalPath(dir)).find((dir) => overlaps(path, dir));
	if (guarded) return { ok: false, reason: `${path} overlaps ${guarded}, which the harness protects` };
	return { ok: true, path };
}

/** The configured secure-yolo folders that pass `checkSecureDir`, canonical and deduplicated; anything else is dropped. */
export function secureYoloDirs(configured: unknown, guard: SecureDirGuard): string[] {
	if (!Array.isArray(configured)) return [];
	const dirs: string[] = [];
	for (const entry of configured) {
		if (typeof entry !== "string") continue;
		const check = checkSecureDir(entry, guard);
		if (check.ok && !dirs.includes(check.path)) dirs.push(check.path);
	}
	return dirs;
}

export interface YoloDirStore {
	read: () => BrigadevSettings;
	write: (update: BrigadevSettings) => void;
}

const YOLO_DIR_USAGE = "Usage: /brigadev:yolo-dir list | add <folder> | remove <folder>";

/** `/brigadev:yolo-dir list|add|remove`: manages `secureYoloDirs` in brigadev.json and names the result. */
export function runYoloDirCommand(args: string, store: YoloDirStore, env: SecureDirGuard & { tempRoots: readonly string[] }): string {
	const trimmed = args.trim();
	const [sub = ""] = trimmed.split(/\s+/);
	const rest = trimmed.slice(sub.length).trim();
	const raw = store.read().secureYoloDirs;
	const configured = Array.isArray(raw) ? raw.filter((entry): entry is string => typeof entry === "string") : [];
	const active = secureYoloDirs(configured, env);

	if (sub === "" || sub === "list") {
		const temp = env.tempRoots.map((root) => `  ${root}  (system temp, built in)`);
		const mine = active.map((root) => `  ${root}`);
		const dropped = configured.filter((entry) => !checkSecureDir(entry, env).ok).map((entry) => `  ${entry}  (ignored: ${(checkSecureDir(entry, env) as { reason: string }).reason})`);
		return `Secure-yolo folders (parent write/edit run there without asking; subagents stay blocked):\n${[...temp, ...mine, ...dropped].join("\n")}\n${YOLO_DIR_USAGE}`;
	}
	if (sub === "add") {
		const check = checkSecureDir(rest, env);
		if (!check.ok) return `brigadev: refused, ${check.reason}`;
		if (active.includes(check.path)) return `brigadev: ${check.path} is already a secure-yolo folder`;
		store.write({ secureYoloDirs: [...configured, check.path] });
		return `brigadev: added ${check.path}; write and edit there run without asking`;
	}
	if (sub === "remove") {
		const expanded = expandHome(rest);
		const target = rest === "" ? "" : canonicalPath(expanded);
		const kept = configured.filter((entry) => entry !== rest && canonicalPath(expandHome(entry)) !== target);
		if (rest === "" || kept.length === configured.length) return `brigadev: ${rest || "(none)"} is not a secure-yolo folder`;
		store.write({ secureYoloDirs: kept });
		return `brigadev: removed ${target}`;
	}
	return YOLO_DIR_USAGE;
}

// --- Search results ---------------------------------------------------------

/** `path:12: text` (a match) or `path-12- text` (a context line), as Pi's grep prints them. */
const GREP_LINE = /^(.+?)[:-]\d+[:-] /;
/** The bracketed notice Pi appends after a blank line when a result list was cut. */
const RESULT_NOTICE = /\n\n\[[^\n]*\]$/;

/**
 * Pi's grep, find, and ls list files under a folder (grep with `rg --hidden`), so a search rooted above a secret folder
 * prints secret contents or names without a `read`. Drops the lines of `text` whose file is sensitive, resolved against
 * `searchPath` (what the tool's `path` argument resolves to), and keeps the tool's own trailing notice. Returns
 * undefined when nothing needs hiding: a search rooted at a file or in a sensitive folder was already decided at the
 * call, so its results are left alone.
 */
export function hideSensitiveResults(toolName: string, text: string, searchPath: string): { text: string; hidden: number } | undefined {
	if (toolName !== "grep" && toolName !== "find" && toolName !== "ls") return undefined;
	if (isSensitivePath(searchPath) || isSensitivePath(`${searchPath}/`)) return undefined;
	try {
		if (!statSync(searchPath).isDirectory()) return undefined;
	} catch {
		return undefined;
	}
	const notice = RESULT_NOTICE.exec(text)?.[0] ?? "";
	const body = notice ? text.slice(0, text.length - notice.length) : text;
	let hidden = 0;
	const kept = body.split("\n").filter((line) => {
		const rel = toolName === "grep" ? GREP_LINE.exec(line)?.[1] : line;
		if (!rel) return true;
		const absolute = `${resolve(searchPath, rel)}${rel.endsWith("/") ? "/" : ""}`;
		if (!isSensitivePath(absolute)) return true;
		hidden++;
		return false;
	});
	if (hidden === 0) return undefined;
	const listing = kept.length > 0 ? `${kept.join("\n")}${notice}` : notice.trim();
	return { text: `${listing}${listing ? "\n" : ""}(${hidden} ${hidden === 1 ? "result" : "results"} from sensitive files hidden)`, hidden };
}
