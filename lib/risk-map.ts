// Path-based risk map: which review a branch needs before a PR. Paths are
// classified by globs into categories; the categories give a tier (T0 tests or
// docs only, T1 ordinary source or prompts, T2 data/security/contract) and the
// review lenses that fit. Config can add globs, never remove any. Security and
// data words match anywhere in a name (a miss would skip verify); concurrency
// words only where a word starts (`jobQueue`, not `Clock`), and UI files add
// the R5 lens.

import { basename } from "node:path";
import { readCurrentBranch } from "./commit-branch.ts";
import { globToRegExp } from "./edit-surfaces.ts";
import { parsePorcelain, type ExecFn } from "./worktree-snapshot.ts";
import { isDocPath } from "./worktree-tree.ts";

export type RiskCategory = "data" | "security" | "contract" | "concurrency" | "delivery";
export type Tier = "T0" | "T1" | "T2";
export type Lens = "R1" | "R2" | "R3" | "R4" | "R5";
/** The five risk categories plus `prompt` (assets that steer models) and the neutral `test` paths. */
export type RiskMap = Record<RiskCategory | "prompt" | "test", string[]>;

const CATEGORIES: readonly RiskCategory[] = ["security", "data", "contract", "concurrency", "delivery"];
const GIT_TIMEOUT_MS = 10_000;

/** A glob for a name containing one of the words, as a file or as a folder. */
const named = (words: string): string[] => [`**/*{${words}}*`, `**/*{${words}}*/**`];

export const DEFAULT_RISK_MAP: RiskMap = {
	security: [...named("auth,permission,guard,secret,credential,crypto,sandbox,trust,sanitiz,payment,checkout,billing"), "**/.env*"],
	data: ["**/migrations/**", ...named("migration,storage,persist,retention,prune,backup"), "**/*.{sql,prisma}"],
	contract: ["**/*.schema.json", "**/openapi*", "**/*.{proto,graphql}", "**/bin/**"],
	concurrency: [],
	delivery: [
		"**/package.json",
		"**/{package-lock.json,pnpm-lock.yaml,yarn.lock,bun.lock,bun.lockb,Cargo.lock,go.sum,poetry.lock,uv.lock}",
		"**/Dockerfile*",
		".github/**",
		"**/{nuxt,next,vite,vitest,astro,svelte,remix,webpack,rollup}.config.*",
	],
	prompt: ["assets/**/*.md", "skills/**/*.md", "prompts/**", "**/{AGENTS,CLAUDE}.md"],
	test: [
		"**/{test,tests,__tests__,__snapshots__,fixtures,e2e,cypress}/**",
		"**/*.{test,spec,stories,story,cy}.*",
		"**/*_test.*",
		"**/test_*",
	],
};

/**
 * Concurrency words, matched where a word starts in any path segment: at the
 * segment start, after a non-alphanumeric or a digit, at a lower-to-upper case
 * change (`jobQueue`), or at the last capital of an acronym. The word may
 * continue (`processes`), but never starts mid-word (`Clock`, `Block`). A miss
 * (`deadlock`, `JOBQUEUE`) only loses the R4 lens: concurrency never raises the
 * tier. Not configurable: config adds globs.
 */
export const CONCURRENCY_WORDS: readonly string[] = ["worker", "queue", "lock", "semaphore", "spawn", "child", "process", "watchdog"];

/** Environment files hold secrets wherever they sit, so they are never test paths. */
const ENV_FILE = /(?:^|\/)\.env[^/]*$/;

/** Files that render UI or style it: they add the R5 lens, and concurrency words do not apply to them (a `ChildRow.vue` spawns nothing). */
const UI_FILE = /\.(?:vue|svelte|astro|jsx|tsx|css|scss|sass|less|styl|html?)$/i;

const isUpper = (ch: string | undefined): boolean => !!ch && /[A-Z]/.test(ch);
const isLower = (ch: string | undefined): boolean => !!ch && /[a-z]/.test(ch);
const isDigit = (ch: string | undefined): boolean => !!ch && /[0-9]/.test(ch);

/** True when a word starts at index `i` of `segment`. */
function wordStart(segment: string, i: number): boolean {
	if (i === 0) return true;
	const prev = segment[i - 1];
	const ch = segment[i];
	if (!/[A-Za-z0-9]/.test(prev)) return true;
	if (isDigit(prev)) return !isDigit(ch);
	if (isLower(prev)) return isUpper(ch);
	return isUpper(ch) && isLower(segment[i + 1]);
}

/** True when one of the words starts a word in one of the path's segments. */
function hasWord(words: readonly string[], path: string): boolean {
	if (words.length === 0) return false;
	for (const segment of path.split("/")) {
		const lower = segment.toLowerCase();
		for (let i = 0; i < segment.length; i++) {
			if (wordStart(segment, i) && words.some((word) => lower.startsWith(word, i))) return true;
		}
	}
	return false;
}

// --- Merging config ----------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Adds the valid globs of one `{category: [globs]}` object to `target`; the problems go to `invalid`. */
function addGlobs(scope: string, source: Record<string, unknown>, target: RiskMap, invalid: string[]): void {
	for (const [category, list] of Object.entries(source)) {
		if (!(CATEGORIES as readonly string[]).includes(category)) invalid.push(`${scope}.${category}: unknown category`);
		else if (!Array.isArray(list)) invalid.push(`${scope}.${category}: not a list`);
		else {
			list.forEach((glob, index) => {
				if (typeof glob !== "string" || !glob.trim()) invalid.push(`${scope}.${category}[${index}]: not a non-empty glob string`);
				else if (!target[category as RiskCategory].includes(glob.trim())) target[category as RiskCategory].push(glob.trim());
			});
		}
	}
}

/**
 * The defaults plus the `risk.paths` globs and the `risk.repos.<repoSlug>` globs.
 * Additive only: nothing is removed and `test` or `prompt` cannot be set, so
 * config can raise a tier but never lower one. Invalid entries are ignored and
 * listed in `invalid`; the defaults are not mutated.
 */
export function mergeRiskMap(defaults: RiskMap, risk: unknown, repoSlug: string): { map: RiskMap; invalid: string[] } {
	const map = Object.fromEntries(Object.entries(defaults).map(([key, globs]) => [key, [...globs]])) as RiskMap;
	const invalid: string[] = [];
	if (risk === undefined) return { map, invalid };
	if (!isRecord(risk)) return { map, invalid: ["risk: not an object"] };
	if (risk.paths !== undefined) {
		if (isRecord(risk.paths)) addGlobs("risk.paths", risk.paths, map, invalid);
		else invalid.push("risk.paths: not an object");
	}
	if (risk.repos !== undefined) {
		if (!isRecord(risk.repos)) invalid.push("risk.repos: not an object");
		else {
			for (const [slug, entry] of Object.entries(risk.repos)) {
				const scope = `risk.repos.${slug}`;
				if (!isRecord(entry)) invalid.push(`${scope}: not an object`);
				else addGlobs(scope, entry, slug === repoSlug ? map : structuredClone(defaults), invalid);
			}
		}
	}
	return { map, invalid };
}

// --- Classification ------------------------------------------------------------

export interface Classification {
	tier: Tier;
	categories: Partial<Record<RiskCategory, string[]>>;
	lenses: Lens[];
}

const compiled = new Map<string, RegExp>();
function matches(globs: readonly string[], path: string): boolean {
	return globs.some((glob) => {
		let regex = compiled.get(glob);
		if (!regex) compiled.set(glob, (regex = globToRegExp(glob, true)));
		return regex.test(path);
	});
}

const normalizePath = (path: string): string => path.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");

/**
 * Tier, categories, and review lenses for changed paths (R5 when a UI file changes). Test paths are
 * neutral (they never raise the tier, whatever else they match); plain docs
 * count as nothing. T2 when data, security, or contract is hit; T1 for any
 * other source or prompt path; T0 otherwise.
 */
export function classifyPaths(paths: readonly string[], map: RiskMap): Classification {
	const categories: Partial<Record<RiskCategory, string[]>> = {};
	let prompt = false;
	let source = false;
	let ui = false;
	for (const raw of new Set(paths)) {
		const path = normalizePath(raw);
		if (!path || (matches(map.test, path) && !ENV_FILE.test(path))) continue;
		if (matches(map.prompt, path)) {
			prompt = true;
			continue;
		}
		if (isDocPath(path)) continue;
		source = true;
		const uiFile = UI_FILE.test(path);
		if (uiFile) ui = true;
		for (const category of CATEGORIES) {
			const word = category === "concurrency" && !uiFile && hasWord(CONCURRENCY_WORDS, path);
			if (word || matches(map[category], path)) (categories[category] ??= []).push(path);
		}
	}
	const hit = (...names: RiskCategory[]) => names.some((name) => categories[name]);
	const tier: Tier = hit("data", "security", "contract") ? "T2" : source || prompt ? "T1" : "T0";
	const lenses: Lens[] = [];
	if (tier !== "T0") {
		if (hit("security", "delivery")) lenses.push("R1");
		if (!source && prompt) lenses.push("R2");
		lenses.push("R3");
		if (hit("data", "concurrency")) lenses.push("R4");
		if (ui) lenses.push("R5");
	}
	return { tier, categories, lenses };
}

// --- The line the model sees ---------------------------------------------------

const MAX_LINE = 140;
const MAX_PATH = 48;
const SHOWN_PATHS = 2;

const shortPath = (path: string): string => (path.length > MAX_PATH ? `…${path.slice(-(MAX_PATH - 1))}` : path);

/** Revise rounds after the review before the PR when `review.maxRounds` is absent or invalid. */
export const DEFAULT_REVIEW_ROUNDS = 2;
const MAX_REVIEW_ROUNDS = 5;

/** `review.maxRounds` from brigadev.json: an integer 0 to 5; anything else is the default, listed in `invalid`. */
export function reviewRounds(settings: unknown): { rounds: number; invalid: string[] } {
	const review = (settings as { review?: unknown } | undefined)?.review;
	if (review === undefined) return { rounds: DEFAULT_REVIEW_ROUNDS, invalid: [] };
	if (!isRecord(review)) return { rounds: DEFAULT_REVIEW_ROUNDS, invalid: ["review: not an object"] };
	const value = review.maxRounds;
	if (value === undefined) return { rounds: DEFAULT_REVIEW_ROUNDS, invalid: [] };
	if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_REVIEW_ROUNDS) return { rounds: value, invalid: [] };
	return { rounds: DEFAULT_REVIEW_ROUNDS, invalid: [`review.maxRounds: not an integer from 0 to ${MAX_REVIEW_ROUNDS}`] };
}

/**
 * `risk T2 security(lib/guard-rules.ts) → before PR: brigadev-verify + R1,R3, ≤2 revise rounds`; T1 `risk T1 → before PR: review R3, ≤2 revise rounds`
 * (`no revise rounds` with 0); T0 `risk T0 → tests only`.
 */
export function formatRiskLine(c: Classification, rounds = DEFAULT_REVIEW_ROUNDS): string {
	if (c.tier === "T0") return "risk T0 → tests only";
	const entries = CATEGORIES.flatMap((category) => {
		const paths = c.categories[category];
		return paths ? [{ category, paths }] : [];
	});
	const detail = (compact: boolean) =>
		entries
			.map(({ category, paths }) => {
				if (compact) return `${category}(${paths.length})`;
				const extra = paths.length > SHOWN_PATHS ? ` +${paths.length - SHOWN_PATHS}` : "";
				return `${category}(${paths.slice(0, SHOWN_PATHS).map(shortPath).join(", ")}${extra})`;
			})
			.join(" ");
	const revise = rounds > 0 ? `≤${rounds} revise rounds` : "no revise rounds";
	const action = `→ before PR: ${c.tier === "T2" ? "brigadev-verify + " : "review "}${c.lenses.join(",")}, ${revise}`;
	const line = (compact: boolean) => ["risk", c.tier, entries.length ? detail(compact) : "", action].filter(Boolean).join(" ");
	return line(false).length <= MAX_LINE ? line(false) : line(true);
}

// --- The branch's changed paths --------------------------------------------------

export interface BranchRisk extends Classification {
	/** Top level of the repository. */
	root: string;
	/** Current branch; null when detached. */
	branch: string | null;
	/** The merge-base the branch was compared with; absent when only the working tree counted. */
	base?: string;
	/** Paths the branch commits since `base` (`base...HEAD`, without the working tree); empty without a base. */
	committed: string[];
	/** A base resolved but `git diff` failed: `committed` is not the branch's real list. */
	committedUnknown?: true;
	/** True when HEAD has commits but no base branch resolved: committed changes were not seen, so the tier is unknown. */
	baseUnknown?: true;
}

/**
 * Classifies what the branch changes: `git diff --name-only <base>...HEAD`
 * plus the working tree (`git status`, renames count both paths). The base is
 * the merge-base with origin/HEAD, else main, master, the repository's
 * `init.defaultBranch`, develop, trunk; with none, only the working tree counts and, when HEAD has
 * commits, the result says `baseUnknown`. `map` may be a function of the repository slug (the
 * top-level folder's name). Undefined outside a git repository or when git fails.
 */
export async function branchRisk(exec: ExecFn, cwd: string, map: RiskMap | ((repoSlug: string) => RiskMap)): Promise<BranchRisk | undefined> {
	const git = async (...args: string[]): Promise<string | undefined> => {
		try {
			const result = await exec("git", args, { cwd, timeout: GIT_TIMEOUT_MS });
			return result.code === 0 ? result.stdout : undefined;
		} catch {
			return undefined;
		}
	};
	const root = (await git("rev-parse", "--show-toplevel"))?.trim();
	if (!root) return undefined;
	const committed = async (): Promise<{ base?: string; paths: string[]; unknown?: boolean }> => {
		const configured = (await git("config", "init.defaultBranch"))?.trim();
		for (const ref of ["origin/HEAD", "main", "master", ...(configured ? [configured] : []), "develop", "trunk"]) {
			const base = (await git("merge-base", "HEAD", ref))?.trim();
			if (!base) continue;
			const diff = await git("diff", "--name-only", "--no-renames", "-z", `${base}...HEAD`);
			return { base, paths: (diff ?? "").split("\0"), unknown: diff === undefined };
		}
		return { paths: [] };
	};
	const [{ base, paths: branchPaths, unknown: diffFailed }, status, branch] = await Promise.all([committed(), git("status", "--porcelain=v1", "-z", "--untracked-files=all"), readCurrentBranch(exec, cwd)]);
	const paths = [...branchPaths.filter(Boolean), ...parsePorcelain(status ?? "")];
	const resolved = typeof map === "function" ? map(basename(root)) : map;
	const unknown = base === undefined && (await git("rev-parse", "--verify", "-q", "HEAD")) !== undefined;
	return { ...classifyPaths(paths, resolved), root, base, branch, committed: branchPaths.filter(Boolean), ...(diffFailed ? { committedUnknown: true as const } : {}), ...(unknown ? { baseUnknown: true as const } : {}) };
}

// --- The notice `check` appends ----------------------------------------------------

const lastNotice = new Map<string, string>();

/** Forgets what was noticed (tests). */
export function resetRiskNotices(): void {
	lastNotice.clear();
}

/**
 * The risk line for the repository at `cwd`, only when the tier or the
 * category set differs from the last notice for this root and branch (the
 * first call always answers). Never throws: undefined also means no git.
 */
/** The risk map for a repository slug: the defaults plus `risk` from brigadev.json (used by check and the PR gate). */
export const riskMapFor = (settings: unknown): ((slug: string) => RiskMap) => {
	const risk = (settings as { risk?: unknown } | undefined)?.risk;
	return (slug) => mergeRiskMap(DEFAULT_RISK_MAP, risk, slug).map;
};

export async function riskNotice(exec: ExecFn, cwd: string, settings: unknown): Promise<string | undefined> {
	try {
		const result = await branchRisk(exec, cwd, riskMapFor(settings));
		// With no base branch the tier is unknown: a line would read T0 for a branch whose commits were not seen.
		if (!result || result.baseUnknown) return undefined;
		const key = `${result.root}\0${result.branch ?? "HEAD"}`;
		const signature = `${result.tier}|${Object.keys(result.categories).sort().join(",")}`;
		if (lastNotice.get(key) === signature) return undefined;
		lastNotice.set(key, signature);
		return formatRiskLine(result, reviewRounds(settings).rounds);
	} catch {
		return undefined;
	}
}
