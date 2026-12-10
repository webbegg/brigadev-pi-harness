// The guard's permission dialogs: what will happen, why the agent does it, and what could go wrong, in plain words.
// "What" and "Risk" come from the guard (the command's classification), so they hold even when the agent says nothing;
// "Why" is the agent's own `# why: <reason>` comment on the command.

import { blankHeredocs, COMMAND_KIND, HOOKS_BYPASS_REASON, HOOKS_PATH_REASON, shellComments, type CommandMatch } from "./command-classifier.ts";
import { commandPreview } from "./permission-policy.ts";

export type RiskLevel = "Low" | "Medium" | "High";

/** One kind of guarded action, in plain words. */
export interface RiskProfile {
	/** Short verb phrase for the title: "push commits to the remote". */
	action: string;
	/** One sentence: what will happen. The dialog adds the classifier's reasons in parentheses. */
	what: string;
	level: RiskLevel;
	/** What could go wrong, concretely. */
	risk: string;
	/** Can it be undone, and how. */
	undo: string;
	/** Who or what it affects. */
	affects: string;
	/** `undo` in a few words, for the card's one risk line: "cannot be undone". */
	undoBrief: string;
	/** `affects` in a few words, after "affects": "everyone who uses the remote". */
	affectsBrief: string;
}

/** What the card shows: the short part always, `details` (the full WHAT IT WILL DO and RISK sections) on request. */
export interface PermissionCard {
	level: RiskLevel;
	/** The actions, capitalized: "Rewrite or delete remote branches + delete or overwrite data". */
	heading: string;
	/** What will happen, in one sentence. */
	summary: string;
	/** The agent's reason, or the warning that it gave none. */
	why: string;
	whyGiven: boolean;
	/** "cannot be undone · affects everyone who uses the remote" (the level is shown next to it). */
	risk: string;
	/** What runs, one entry per line: "$ git push --force", "read .env". */
	subject: string[];
	/** Always shown: the PR gate's reasons. */
	extra?: string;
	details: string;
	question: string;
	/** Offered only when every action is Low or Medium: the actions a "yes for this session" stops asking about. */
	sessionActions?: string[];
}

/** The third answer's label. */
export const SESSION_LABEL = "Yes, and don't ask again this session";
/**
 * The actions a "yes for this session" may cover: opening a PR, writing to a PR or issue, and a plain push (`CommandMatch.push`; the guard
 * also needs HEAD on a feature branch). Everything else always asks: High actions, and Medium ones too wide for one yes (any `gh api`
 * write, a merge, a dependency change, a commit on the default branch, an MCP push).
 */
export const SESSION_GRANT_ACTIONS: ReadonlySet<string> = new Set(["open a pull request", "write to GitHub", "push commits to the remote"]);

/** True when a "yes for this session" may cover these matches (the guard adds the push's branch check). */
export function grantable(matches: readonly CommandMatch[]): boolean {
	return (
		matches.length > 0 &&
		matches.every((match) => {
			const profile = profileFor(match);
			// A PR opened through `gh api` is any API write that names a pulls endpoint: only `gh pr create` is covered.
			if (profile === OPEN_PR && match.reason !== "gh pr create") return false;
			return profile.level !== "High" && SESSION_GRANT_ACTIONS.has(profile.action) && (profile !== PUSH || match.push !== undefined);
		})
	);
}

export interface PermissionDialog {
	title: string;
	/** The short version as text: the summary, why, risk, the command, the question. Pi's confirm and select (T3 Code, RPC) show it. */
	body: string;
	/** The full sections, behind "Show details". */
	details: string;
	card: PermissionCard;
	/** Set when the card offers "yes for this session". */
	sessionLabel?: string;
}

const LEVEL_RANK: Record<RiskLevel, number> = { Low: 0, Medium: 1, High: 2 };
const WHY_MAX_CHARS = 300;
/** Risks listed in full; the rest are named in one line, so the dialog stays short enough to show its Yes/No. */
const MAX_LISTED = 3;
// `s`: a `\r` inside the comment is part of the reason (made visible below), not its end.
const WHY_COMMENT = /^#[ \t]*why:[ \t]*(\S.*)$/is;
const WHY_LINE = /^[ \t]*#[ \t]*why:/i;
// C0 and C1 controls but the tab, and the Unicode line and paragraph separators: a terminal or the TUI acts on them.
const CONTROL = new RegExp(`[\\x00-\\x08\\x0a-\\x1f\\x7f-\\x9f${String.fromCharCode(0x2028, 0x2029)}]`, "g");

export const WHY_MISSING = "⚠ The agent did not say why. Consider answering No and asking it first.";
export const WHY_NOT_ATTACHED = "⚠ No reason attached: this tool cannot carry a `# why:` note. Check the agent's last message.";

/** Control characters as visible escapes (`\r`, `\x1b`, the line separator): text from the agent cannot move the cursor, hide lines, or draw fake ones. */
export function visible(text: string): string {
	return text.replace(CONTROL, (ch) => {
		if (ch === "\r") return "\\r";
		if (ch === "\n") return "\\n";
		const code = ch.charCodeAt(0);
		return code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u${code.toString(16).padStart(4, "0")}`;
	});
}

/**
 * The reason a command gives for itself: its first `# why: <reason>` shell comment (its own line or after a command), made
 * visible and clipped; undefined when it has none. Quoted text and heredoc bodies are data, never the reason.
 */
export function whyNote(command: string): string | undefined {
	for (const comment of shellComments(blankHeredocs(command))) {
		const reason = WHY_COMMENT.exec(comment)?.[1].trim();
		if (!reason) continue;
		const chars = Array.from(visible(reason));
		return chars.length > WHY_MAX_CHARS ? `${chars.slice(0, WHY_MAX_CHARS - 1).join("")}…` : chars.join("");
	}
	return undefined;
}

/**
 * The command without its leading `# why:` lines: the dialog shows the reason under WHY, not twice. Only leading lines go,
 * where the shell surely reads them as comments; a later one may be data (a heredoc), so the preview keeps it.
 */
function withoutLeadingWhy(command: string): string {
	const lines = command.trim().split("\n");
	let start = 0;
	while (start < lines.length && WHY_LINE.test(lines[start])) start++;
	return lines.slice(start).join("\n").trim() || command;
}

const COMMIT: RiskProfile = {
	action: "commit outside a feature branch",
	what: "Saves a commit where the guard asks first: the default branch, another repository, or a branch it could not read.",
	level: "Medium",
	risk: "The change lands without a PR or a review (an amend also replaces the last commit).",
	undo: "Yes, with git revert, or git reset before it is pushed (an amended commit is still in git reflog).",
	affects: "Only your machine, until it is pushed.",
	undoBrief: "can be undone",
	affectsBrief: "only your machine until it is pushed",
};
const PUSH: RiskProfile = {
	action: "push commits to the remote",
	what: "Uploads commits to the remote repository.",
	level: "Medium",
	risk: "The commits become visible to the team and CI runs on them.",
	undo: "Partly: the remote branch can be deleted, but others may already have it.",
	affects: "The remote repository; others will see it.",
	undoBrief: "partly undoable",
	affectsBrief: "the remote; the team will see it",
};
const REPO_PUSH: RiskProfile = {
	action: "create a repository and push to it",
	what: "Creates a GitHub repository and uploads commits to it.",
	level: "Medium",
	risk: "The code leaves your machine; with a public repository, anyone can see it.",
	undo: "Partly: the repository can be deleted, but others may already have a copy.",
	affects: "Your GitHub account, and everyone who can see the new repository.",
	undoBrief: "partly undoable",
	affectsBrief: "everyone who can see the new repository",
};
const PUSH_AND_PR: RiskProfile = {
	action: "push and open a pull request",
	what: "Uploads the branch and opens a pull request on GitHub.",
	level: "Medium",
	risk: "The commits become visible and CI runs; the reviewers are notified.",
	undo: "Partly: the PR can be closed and the branch deleted, but both stay in the history.",
	affects: "The remote repository and its team.",
	undoBrief: "partly undoable",
	affectsBrief: "the remote and its team",
};
const OPEN_PR: RiskProfile = {
	action: "open a pull request",
	what: "Opens a pull request on GitHub.",
	level: "Low",
	risk: "It notifies the reviewers; the title and description are public in the repository.",
	undo: "Partly: the PR can be closed, but it stays in the history.",
	affects: "The repository's team.",
	undoBrief: "partly undoable",
	affectsBrief: "the repository's team",
};
const GITHUB_WRITE: RiskProfile = {
	action: "write to GitHub",
	what: "Writes to a GitHub pull request or issue (a comment, a review, an edit, a new issue).",
	level: "Low",
	risk: "The text is public in the repository and notifies whoever follows it.",
	undo: "Partly: it can be edited or closed, but the notifications already went out.",
	affects: "Anyone who can see the repository.",
	undoBrief: "partly undoable",
	affectsBrief: "anyone who can see the repository",
};
const GITHUB_API: RiskProfile = {
	action: "change data through the GitHub API",
	what: "Sends a write request to the GitHub API.",
	level: "Medium",
	risk: "It changes data on GitHub directly, without the checks of the usual commands.",
	undo: "Depends on the endpoint.",
	affects: "The GitHub repository or account.",
	undoBrief: "undo depends on the endpoint",
	affectsBrief: "the GitHub repository or account",
};
const MERGE: RiskProfile = {
	action: "merge a pull request",
	what: "Merges a pull request into its base branch.",
	level: "Medium",
	risk: "The change lands in the base branch, and anything that deploys from it may ship.",
	undo: "Partly: with a revert commit.",
	affects: "Everyone working on the base branch.",
	undoBrief: "undone only with a revert",
	affectsBrief: "everyone on the base branch",
};
const PUBLISH: RiskProfile = {
	action: "publish or withdraw a release or package",
	what: "Publishes, changes, or withdraws a release, package, or image.",
	level: "High",
	risk: "Whoever installs or downloads it gets the change as soon as it is out.",
	undo: "Usually not cleanly: a published version cannot be reused, and a withdrawn one may already be in use.",
	affects: "Public: every user of the package or repository.",
	undoBrief: "cannot be cleanly undone",
	affectsBrief: "every user of the package",
};
const REMOTE_REWRITE: RiskProfile = {
	action: "rewrite or delete remote branches",
	what: "Force-pushes or deletes refs on the remote repository.",
	level: "High",
	risk: "Commits on the remote can be lost, for you and for everyone who works on that branch.",
	undo: "Hard: only if someone still has the old commits.",
	affects: "The remote repository and everyone using it.",
	undoBrief: "hard to undo",
	affectsBrief: "everyone who uses the remote",
};
const DESTRUCTIVE: RiskProfile = {
	action: "delete or overwrite data",
	what: "Deletes or overwrites data.",
	level: "High",
	risk: "Whatever it deletes or rewrites can be lost, including work that was never committed.",
	undo: "Usually not; a few forms (an archive, a rename, a rebase) can be reverted with effort.",
	affects: "The files, history, or data it targets.",
	undoBrief: "usually cannot be undone",
	affectsBrief: "the files or data it targets",
};
const SUDO: RiskProfile = {
	action: "run with administrator rights",
	what: "Runs a command with administrator rights (sudo).",
	level: "High",
	risk: "With admin rights the command can change any part of the system.",
	undo: "Depends on the command.",
	affects: "The whole system.",
	undoBrief: "undo depends on the command",
	affectsBrief: "the whole system",
};
const REMOTE_CODE: RiskProfile = {
	action: "run downloaded or generated code",
	what: "Pipes downloaded or generated text into a shell or interpreter, which runs it.",
	level: "High",
	risk: "The code runs unseen, with your user's rights.",
	undo: "Depends on what the code does.",
	affects: "Your machine and your account.",
	undoBrief: "undo depends on the code",
	affectsBrief: "your machine and account",
};
const DEPENDENCY: RiskProfile = {
	action: "change dependencies",
	what: "Installs, upgrades, or removes third-party packages.",
	level: "Medium",
	risk: "It brings third-party code into the project, and install scripts run right away.",
	undo: "Yes: uninstall it, or restore the lockfile.",
	affects: "The project, and your machine while the scripts run.",
	undoBrief: "can be undone",
	affectsBrief: "the project and your machine",
};
const SECRETS: RiskProfile = {
	action: "change secrets or variables",
	what: "Sets or deletes a GitHub Actions secret or variable.",
	level: "High",
	risk: "CI and deploys use the new value at once; a secret's old value is gone, since GitHub never shows it again.",
	undo: "Only by setting the old value again, if you still have it.",
	affects: "Every workflow and deploy that reads it.",
	undoBrief: "only if you still have the old value",
	affectsBrief: "every workflow that reads it",
};
const VISIBILITY: RiskProfile = {
	action: "change a repository's visibility",
	what: "Makes a GitHub repository public, private, or internal.",
	level: "High",
	risk: "Made public, its code and history are visible to anyone; made private, forks and stars are lost.",
	undo: "Not for what others already saw or copied; forks and stars do not come back.",
	affects: "Everyone who can, or could, see the repository.",
	undoBrief: "cannot be cleanly undone",
	affectsBrief: "everyone who can see the repository",
};
const REPO_ACCESS: RiskProfile = {
	action: "give a key access to a repository",
	what: "Adds a deploy key to a GitHub repository, or an SSH or GPG key to your GitHub account.",
	level: "High",
	risk: "Whoever holds the private key can read the repository (an account key: every repository you can reach), and push if the key may write.",
	undo: "Yes: delete the key, but what it already read or pushed stays.",
	affects: "The repository and its team.",
	undoBrief: "undoable; what it did stays",
	affectsBrief: "the repository and its team",
};
const REPO_SETTINGS: RiskProfile = {
	action: "change GitHub repository settings",
	what: "Changes a GitHub repository's settings or labels, renames it, or moves an issue to another repository.",
	level: "Medium",
	risk: "The team sees the change at once; a rename or a moved issue breaks links and scripts that name the old place.",
	undo: "Yes, by changing it back; links to a moved issue may stay broken.",
	affects: "The repository and its team.",
	undoBrief: "can be changed back",
	affectsBrief: "the repository and its team",
};
const WORKFLOW: RiskProfile = {
	action: "run or change CI workflows",
	what: "Runs, reruns, cancels, enables, or disables a GitHub Actions workflow.",
	level: "Medium",
	risk: "A workflow can deploy, publish, or spend CI minutes; disabling one stops its checks.",
	undo: "Partly: a disabled workflow can be enabled again, but what a run did stays done.",
	affects: "The repository's CI, and whatever the workflow deploys to.",
	undoBrief: "what a run did stays done",
	affectsBrief: "CI and what it deploys to",
};
const GIST: RiskProfile = {
	action: "upload a gist",
	what: "Uploads files to a GitHub gist.",
	level: "Medium",
	risk: "The files leave your machine; a secret gist is still readable by anyone with its link, a public one by anyone.",
	undo: "Partly: the gist can be deleted, but others may already have a copy.",
	affects: "Anyone with the gist's link.",
	undoBrief: "partly undoable",
	affectsBrief: "anyone with the link",
};
const CREDENTIALS: RiskProfile = {
	action: "reveal or change GitHub credentials",
	what: "Prints the GitHub token, or logs in, out, switches account, widens the token's scopes, or makes git use gh's token.",
	level: "High",
	risk: "A printed token lands in the transcript and the model's context; a changed login changes what every later command may do.",
	undo: "A revealed token only by revoking it; a login change by logging back in.",
	affects: "Your GitHub account and everything it can reach.",
	undoBrief: "a revealed token must be revoked",
	affectsBrief: "your GitHub account",
};
const ALIAS: RiskProfile = {
	action: "add a gh alias",
	what: "Adds a gh alias: a new name that runs another gh command, or a shell command.",
	level: "High",
	risk: "Under the new name, any command can run later without the guard knowing what it does.",
	undo: "Yes: `gh alias delete`, but what it already ran stays done.",
	affects: "Your gh setup, and every later command run through the alias.",
	undoBrief: "can be deleted; what it ran stays",
	affectsBrief: "every later gh command",
};
/** A commit or push without the project's git hooks, or a change of which hooks git runs (ecc map 1 S1). */
const HOOKS_BYPASS: RiskProfile = {
	action: "skip the project's git hooks",
	what: "Commits or pushes without the project's git hooks (lint, tests, secret scans), or changes which hooks git runs.",
	level: "High",
	risk: "The checks the project relies on do not run: broken, unformatted, or secret-bearing changes can land unnoticed.",
	undo: "The commit can be amended or reverted and the setting set back, but nothing re-runs the skipped hooks on what already landed.",
	affects: "This repository, and everyone who relies on its hooks.",
	undoBrief: "the skipped checks never run",
	affectsBrief: "this repository",
};
/** A guarded action this file has no words for yet: never shown as harmless. */
const UNKNOWN: RiskProfile = {
	action: "run an action the guard flags",
	what: "Runs an action the guard asks about.",
	level: "High",
	risk: "The guard has no plain description for this action: read the command and the reason in parentheses carefully.",
	undo: "Unknown.",
	affects: "Unknown.",
	undoBrief: "may not be undoable",
	affectsBrief: "unknown",
};

/** The plain-words profile of one classified match (a shell command or an MCP tool). */
export function profileFor(match: CommandMatch): RiskProfile {
	const { kind, reason } = match;
	switch (kind) {
		case COMMAND_KIND.DESTRUCTIVE:
			return /push rewrites or deletes remote refs/.test(reason) ? REMOTE_REWRITE : DESTRUCTIVE;
		case COMMAND_KIND.PRIVILEGED:
			return /^piping into /.test(reason) ? REMOTE_CODE : /sudo/.test(reason) ? SUDO : UNKNOWN;
		case COMMAND_KIND.DEPENDENCY:
			return DEPENDENCY;
		case COMMAND_KIND.PUBLISH:
			return /^gh pr merge$|merges a PR/.test(reason) ? MERGE : PUBLISH;
		case COMMAND_KIND.DELIVERY:
			if (reason === HOOKS_BYPASS_REASON || reason === HOOKS_PATH_REASON) return HOOKS_BYPASS;
			if (match.commit) return COMMIT;
			if (/^git (subtree )?push$|pushes to a remote branch/.test(reason)) return PUSH;
			if (/^gh repo create --push$/.test(reason)) return REPO_PUSH;
			if (/pushes and opens a PR/.test(reason)) return PUSH_AND_PR;
			if (/^gh pr create$|^gh api opens a PR$/.test(reason)) return OPEN_PR;
			if (/changes a secret or variable$/.test(reason)) return SECRETS;
			if (/^gh repo edit changes the visibility$/.test(reason)) return VISIBILITY;
			if (/grants a key access$/.test(reason)) return REPO_ACCESS;
			if (/reveals or changes GitHub credentials$/.test(reason)) return CREDENTIALS;
			if (/adds a gh alias$/.test(reason)) return ALIAS;
			if (/^gh [a-z]+ [a-z -]+ changes repository settings$|^gh repo create creates a repository$/.test(reason)) return REPO_SETTINGS;
			if (/runs or changes a CI workflow$/.test(reason)) return WORKFLOW;
			if (/uploads a gist$/.test(reason)) return GIST;
			if (/^gh (pr|issue) [a-z]+$|writes to a PR or issue/.test(reason)) return GITHUB_WRITE;
			if (/^gh api /.test(reason)) return GITHUB_API;
			return UNKNOWN;
		default:
			return UNKNOWN;
	}
}

/** A path read or written that commonly holds secrets; `isDirectory`: the folder a background command starts in. */
export function sensitiveProfile(isWrite: boolean, isDirectory = false): RiskProfile {
	if (isDirectory) {
		return {
			action: "work in a folder that may hold secrets",
			what: "Starts a command in a folder that commonly holds secrets or credentials.",
			level: "High",
			risk: "The command can read or change the keys and tokens there, and its output can bring them into the model's context.",
			undo: "Not for what was read; changed files only if they have a backup.",
			affects: "Your credentials.",
			undoBrief: "what is read cannot be unread",
			affectsBrief: "your credentials",
		};
	}
	return isWrite
		? {
				action: "change a file that may hold secrets",
				what: "Writes to a file that commonly holds secrets or credentials.",
				level: "High",
				risk: "A wrong edit can break or leak keys and tokens; what the file holds also enters the model's context.",
				undo: "Only if the file has a backup or is tracked by git.",
				affects: "Your credentials.",
				undoBrief: "undone only from a backup",
				affectsBrief: "your credentials",
			}
		: {
				action: "read a file that may hold secrets",
				what: "Reads a file that commonly holds secrets or credentials.",
				level: "High",
				risk: "Its contents (keys, tokens) enter the model's context.",
				undo: "No: once read, it has been seen.",
				affects: "Your credentials.",
				undoBrief: "cannot be unread",
				affectsBrief: "your credentials",
			};
}

/** A write outside the project root; the grant covers `target` for the rest of the session. */
export function outsideProfile(projectRoot: string, target: string): RiskProfile {
	return {
		action: "change files outside the project",
		what: `Writes outside the project root (${projectRoot}).`,
		level: "Medium",
		risk: `Files there are not this project's, and git does not track them here. Saying yes allows any write under ${target} for this session.`,
		undo: "Only by editing them back; there is no project history there.",
		affects: `Whatever uses files under ${target}.`,
		undoBrief: "undone only by hand",
		affectsBrief: `files under ${target}`,
	};
}

/** The actions (and their levels) a set of matches asks about: what a session grant is keyed by. */
export function actionsOf(matches: readonly CommandMatch[]): Array<{ action: string; level: RiskLevel }> {
	return group(matches).map(({ profile }) => ({ action: profile.action, level: profile.level }));
}

/** One profile per action, with the classifier's reasons that led to it; highest level first. */
function group(matches: readonly CommandMatch[]): Array<{ profile: RiskProfile; reasons: string[] }> {
	const byAction = new Map<string, { profile: RiskProfile; reasons: string[] }>();
	for (const match of matches) {
		const profile = profileFor(match);
		const entry = byAction.get(profile.action) ?? { profile, reasons: [] };
		if (!entry.reasons.includes(match.reason)) entry.reasons.push(match.reason);
		byAction.set(profile.action, entry);
	}
	return [...byAction.values()].sort((a, b) => LEVEL_RANK[b.profile.level] - LEVEL_RANK[a.profile.level]);
}

const withReasons = (what: string, reasons: readonly string[]) => (reasons.length === 0 ? what : `${what.replace(/\.$/, "")} (${reasons.map(visible).join("; ")}).`);
const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The `what` sentences as one: "Force-pushes or deletes refs on the remote repository; deletes or overwrites data." */
function summarize(profiles: readonly RiskProfile[], more: number): string {
	const parts = profiles.map(({ what }, index) => {
		const text = what.replace(/\.$/, "");
		return index === 0 ? text : text.charAt(0).toLowerCase() + text.slice(1);
	});
	return `${parts.join("; ")}${more > 0 ? `; and ${more} more action${more === 1 ? "" : "s"}` : ""}.`;
}

/**
 * The dialog for one guarded action. `subject` is what runs, one entry per line, already bounded (`$ git push`, `read .env`);
 * `why` is the agent's reason (undefined: it gave none, and `whyMissing` is shown); `extra` is always shown (the PR gate's reasons).
 */
export function permissionDialog(input: { items: ReadonlyArray<{ profile: RiskProfile; reasons?: readonly string[] }>; subject: readonly string[]; why?: string; whyMissing?: string; question: string; extra?: string; sessionGrant?: boolean }): PermissionDialog {
	const listed = input.items.slice(0, MAX_LISTED);
	const more = input.items.slice(MAX_LISTED);
	const top = input.items.reduce((max, item) => (LEVEL_RANK[item.profile.level] > LEVEL_RANK[max] ? item.profile.level : max), "Low" as RiskLevel);
	const lead = listed[0]?.profile ?? UNKNOWN;
	const risk =
		listed.length === 1
			? [`  ${lead.risk}`, `  Can it be undone?   ${lead.undo}`, `  Who does it affect? ${lead.affects}`]
			: listed.flatMap(({ profile }) => [`  ${capitalize(profile.action)} (● ${profile.level}): ${profile.risk}`, `    Can it be undone?   ${profile.undo}`, `    Who does it affect? ${profile.affects}`]);
	if (more.length > 0) risk.push(`  +${more.length} more: ${more.map(({ profile }) => `${profile.action} (● ${profile.level})`).join(", ")}`);
	const details = ["WHAT IT WILL DO", ...input.items.map(({ profile, reasons }) => `  ${withReasons(profile.what, reasons ?? [])}`), "", `RISK  ● ${top}`, ...risk].join("\n");

	const actions = listed.map(({ profile }) => profile.action).join(" + ") + (more.length > 0 ? ` +${more.length} more` : "");
	const why = input.why ?? input.whyMissing ?? WHY_MISSING;
	// The PR gate's reasons name branches and paths: their control characters are shown, like the command's.
	const extra = input.extra ? input.extra.split("\n").map(visible).join("\n") : undefined;
	const card: PermissionCard = {
		level: top,
		heading: capitalize(actions),
		summary: summarize(listed.map(({ profile }) => profile), more.length),
		why,
		whyGiven: input.why !== undefined,
		// The lead action is the riskiest: its undo and reach are the ones to weigh.
		risk: `${lead.undoBrief} · affects ${lead.affectsBrief}`,
		subject: [...input.subject],
		...(extra ? { extra } : {}),
		details,
		question: input.question,
		...(input.sessionGrant && input.items.length > 0 && input.items.every(({ profile }) => profile.level !== "High" && SESSION_GRANT_ACTIONS.has(profile.action)) ? { sessionActions: input.items.map(({ profile }) => profile.action) } : {}),
	};
	const body = [
		card.summary,
		"",
		`Why   ${why}`,
		`Risk  ● ${top} · ${card.risk}`,
		"",
		...card.subject.map((line) => `  ${line}`),
		...(extra ? ["", extra] : []),
		"",
		input.question,
	].join("\n");
	return { title: `brigadev · Needs your permission: ${actions}`, body, details, card, ...(card.sessionActions ? { sessionLabel: SESSION_LABEL } : {}) };
}

/** `sessionGrant: false`: no "yes for this session" (the PR gate's own question, which a grant never skips; a push the grant may not cover). */
export interface DialogOptions {
	sessionGrant?: boolean;
}

/** The dialog for a guarded shell command: the matches that need the user's yes, the command, and its `# why:` note. */
export function commandDialog(command: string, matches: readonly CommandMatch[], extra?: string, question = "Run it?", { sessionGrant = true }: DialogOptions = {}): PermissionDialog {
	const lines = commandPreview(withoutLeadingWhy(command)).split("\n");
	const subject = lines.map((line, index) => `${index === 0 ? "$ " : "  "}${visible(line)}`);
	return permissionDialog({ items: group(matches), subject, why: whyNote(command), whyMissing: WHY_MISSING, question, extra, sessionGrant: sessionGrant && grantable(matches) });
}

/** The dialog for a guarded MCP tool call: `preview` is the tool name and its clipped input. */
export function toolDialog(preview: string, matches: readonly CommandMatch[], extra?: string, question = "Run it?", { sessionGrant = true }: DialogOptions = {}): PermissionDialog {
	return permissionDialog({ items: group(matches), subject: preview.split("\n").map(visible), whyMissing: WHY_NOT_ATTACHED, question, extra, sessionGrant: sessionGrant && grantable(matches) });
}

/** The dialog before a tool touches a path that commonly holds secrets; `why` is the `# why:` note of a shell tool's command. */
export function sensitiveFileDialog(toolName: string, rawPath: string, isWrite: boolean, why?: string, isDirectory = false): PermissionDialog {
	return permissionDialog({ items: [{ profile: sensitiveProfile(isWrite, isDirectory) }], subject: [`${toolName} ${visible(rawPath)}`], why, whyMissing: WHY_NOT_ATTACHED, question: "Allow?" });
}

/** A shell write to a protected path: the agent folder (brigadev.json), ~/.pi, the harness, credential or shell startup files, git hooks. */
export function protectedProfile(targets: readonly string[]): RiskProfile {
	const listed = targets.join(", ");
	return {
		action: "change a protected file",
		what: `Writes ${listed}: harness settings, credentials, shell startup files, or code that runs later.`,
		level: "High",
		risk: "These files change what the harness allows (auto-approve, permission mode), what your shell runs, or which keys are used; the agent must not change them without you.",
		undo: "Only if the file has a backup.",
		affects: "The harness and your shell, in every session.",
		undoBrief: "undone only from a backup",
		affectsBrief: "every session",
	};
}

/** The dialog before a shell command that writes a protected path (S7): asked every time, never granted for the session. */
export function protectedWriteDialog(command: string, targets: readonly string[]): PermissionDialog {
	const lines = commandPreview(withoutLeadingWhy(command)).split("\n");
	const subject = lines.map((line, index) => `${index === 0 ? "$ " : "  "}${visible(line)}`);
	return permissionDialog({ items: [{ profile: protectedProfile(targets.map(visible)) }], subject, why: whyNote(command), whyMissing: WHY_MISSING, question: "Run it?" });
}

/** The dialog before a write outside the project root; a yes grants writes under `target` for the session. */
export function outsideWriteDialog(toolName: string, absolute: string, projectRoot: string, target: string, why?: string): PermissionDialog {
	const shown = visible(target);
	return permissionDialog({ items: [{ profile: outsideProfile(visible(projectRoot), shown) }], subject: [`${toolName} ${visible(absolute)}`], why, whyMissing: WHY_NOT_ATTACHED, question: `Allow writes under ${shown} for this session?` });
}
