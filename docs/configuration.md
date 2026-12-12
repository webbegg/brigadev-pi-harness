# Configuration

## `~/.pi/agent/brigadev.json`

All keys are optional; `PI_CODING_AGENT_DIR` relocates the agent folder.

```json
{
  "defaultMode": "normal",
  "secureYoloDirs": ["/Users/you/scratch"],
  "bridgePricing": true,
  "codemode": true,
  "ui": { "footer": true, "header": true, "compactTools": true },
  "check": { "test": "npm test" },
  "review": { "maxRounds": 2 },
  "plans": { "autoApprove": false },
  "context": { "enabled": true, "compactAt": 160000, "idleCompactMinutes": 60, "idleCompactMin": 100000 },
  "risk": { "paths": { "data": ["db/**"] }, "repos": { "my-repo": { "security": ["src/policy/**"] } } }
}
```

- `defaultMode`: `normal` or `yolo` (`/brigadev:mode default <mode>`). Anything else falls back to `normal`.
- `secureYoloDirs`: managed with `/brigadev:yolo-dir`; hand-edited entries that fail its checks are ignored (`/brigadev:yolo-dir list` says why).
- `bridgePricing`: price zero-cost `claude-bridge` turns at the API list price.
- `codemode`: `false` stops the harness from enabling Pi's `codemode` tool in the parent session (`/brigadev:codemode`).
- `ui.footer` (`/brigadev:ui footer on|off`); `ui.header` (`/brigadev:ui header on|off`), the branded startup header in place of Pi's: `false` brings Pi's back at once, and it never shows in subagent sessions, outside the TUI, or under Pi's `quietStartup: true`; and `ui.compactTools` (one-line rows for built-in tools; read at startup, `/reload` applies it).
- `check.test`: the test command the `check` tool runs; when absent it is detected (`npm test`, `pytest`, `cargo test`, `go test`). The tool also takes `command`, `focus` (appended, for example one test file) and `timeoutSeconds` (default 600).
- `review.maxRounds`: the revise rounds after the review before the PR (see Review tiers), an integer from 0 to 5, default 2. The `check` risk line names it (`≤2 revise rounds`, or `no revise rounds` for 0). Anything else falls back to 2, and `/brigadev:doctor` lists it.
- `plans.autoApprove`: auto-approve of clean plans. `true` approves every plan whose review is clean, in every session (code writes the `Approved:` line with an `auto-approve` Log line, and the agent builds it); `false` never offers it; absent, the first clean plan of a session offers This session / Always / No. Plans with `(allow)` decisions always wait for `/brigadev:ready`. `/brigadev:autoapprove always|never` writes it, `on|off` sets one session. Anything but a boolean counts as absent.
- `context`: automatic compaction through Pi's `ctx.compact`. At a turn boundary it compacts when context reaches `compactAt` tokens (`0` turns that rule off); before a request that arrives after `idleCompactMinutes` idle minutes (`0` turns it off) it compacts if context holds at least `idleCompactMin` tokens, then continues. `enabled: false` disables both. It adds no text to the model's context; `/brigadev:doctor` shows the settings and the last compaction.
- `risk`: extra globs for the risk map (see Review tiers), per category (`data`, `security`, `contract`, `concurrency`, `delivery`) for every repository (`paths`) or one repository by its top-level folder name (`repos`). Additive only: entries raise a tier, never lower it; invalid entries are ignored and `/brigadev:doctor` lists them.

## Other files and variables

- `~/.pi/agent/brigadev-profiles.json`: model routing profiles ([subagents.md](subagents.md)).
- Repo docs folder `~/.brigadev/<repo>/` (`BRIGADEV_HOME` overrides `~/.brigadev`): feature documents in `tasks/`, review ledgers in `reviews/`, the evidence log in `evidence/`, and subagent runs in `runs/`. `<repo>` is the basename of the main worktree root, so every worktree of a repository shares one folder; outside git it is the directory name. The parent writes there without asking; subagents cannot. `/brigadev:status` and `/brigadev:doctor` print the resolved path.
- `BRIGADEV_STALL_TIMEOUT_MS`, `BRIGADEV_TOOL_STALL_TIMEOUT_MS`: child stall limits.
- Orchestrator rules live in `assets/orchestrator.md` and the lazy files next to it (`delegation.md`, `odd-tracking.md`, `diagnosis.md`), re-read on every prompt; skills in `skills/*/SKILL.md` (then `/reload`). `/brigadev:harness off` drops the orchestrator prompt for the session (A/B testing).

## The `brigadev` command

`bin/brigadev.mjs` (installed with `npm i -g github:webbegg/brigadev`, or `npm link` from a checkout) starts Pi with `-e <package root>` and `PI_CODING_AGENT_DIR=<home>`. It never writes brigadev into a `settings.json`. macOS and Linux only.

- **Homes:** the default is its own home, `~/.brigadev/.launcher/agent` (under `BRIGADEV_HOME` when set), created with mode 0700 on first launch, with a hint to `/login` there. `--link` uses your pi home (an exported `PI_CODING_AGENT_DIR`, else `~/.pi/agent`) and never creates or writes it. `--home <path>` (or `--home=<path>`) uses any folder. `--isolated` forces the default over a saved choice. Use one of these flags at most. `brigadev.json` and profiles live in the selected home, so each home has its own.
- **First-run settings:** when the launcher's own home has no `settings.json`, or the launcher creates the folder for `--home` or a saved path, it writes one from `assets/launcher-settings.json` that turns off Pi's `llama.cpp` and `tool-search` built-ins (`codemode` and `mcp` stay on). An existing folder is left as it is, so `brigadev --home ~/.pi/agent` never changes plain `pi`. The file is never rewritten after that: edit it as you like, for example remove an entry or add `+builtin:<name>`.
- **`brigadev home`** prints the active mode and folder. `brigadev home link`, `brigadev home isolated`, or `brigadev home <path>` saves the default in `~/.brigadev/.launcher/config.json`; a relative path is saved absolute, and `./link` is a folder named `link`. A flag still wins over the saved choice.
- **Arguments:** launcher flags come first. Everything else goes to Pi unchanged, including `--` and what follows it. Pi subcommands (`install`, `remove`, `uninstall`, `update`, `list`, `config`, `auth`, `mcp`) run against the selected home without `-e`, for example `brigadev install npm:x` installs into the launcher's home. `--agent-dir` is refused: use `--home`.
- **Resume a session:** `brigadev [--home <path>] --session <id>`. The `pi --agent-dir … --session …` line that Pi prints on exit starts Pi without brigadev.
- **Already installed:** when the selected home's `settings.json`, or the project's `.pi/settings.json`, declares brigadev (`npm:brigadev`, a git or URL source of `brigadev`, or a local path to it; the pre-0.33 names `npm:brigadev-harness` and `brigadev-pi-harness` count too), the launcher adds no `-e` and uses that copy, so tools never load twice. A project declaration loads only if Pi trusts the project; with `-na`/`--no-approve` it is ignored.
- **Pi:** `BRIGADEV_PI` (an executable path), then `pi` on `PATH`, then an `@earendil-works/pi-coding-agent` installed next to brigadev.
- **Subagents** started from a launcher session load every brigadev extension through `-e`, the same set a plain `pi` child gets from settings (`BRIGADEV_LAUNCHER_PACKAGE` marks the session).

## Delivery

An authorized change on the default branch starts a `type/description` branch, and each finished work unit is committed (Conventional Commits, with its tests and docs). Push, PR, and merge stay your decisions and go through the guard. Before a PR the agent follows the branch's review tier (below) and saves any review ledger to `reviews/`. The PR body follows the repository template, else Summary / Changes / Test plan / Risk. Chaining oversized changes is in `skills/brigadev-branch-pr/references/chaining-details.md`.

## Review tiers

The branch's changed paths (against its merge-base with the default branch — `origin/HEAD`, `main`, `master`, `init.defaultBranch`, `develop`, or `trunk`, whichever resolves first — plus uncommitted changes; when none resolves, `check` prints no line and the PR gate asks) set a tier through a path-based risk map (`lib/risk-map.ts` defaults plus `risk` above). `check` prints it as one line when it changes, for example `risk T2 security(lib/guard-rules.ts) → before PR: brigadev-verify + R1,R3, ≤2 revise rounds`.

| Tier | When | Before the PR |
| --- | --- | --- |
| T0 | only tests, fixtures, or plain docs | a passing full-suite run on HEAD (the PR gate); no review, disclosed in the PR Risk line |
| T1 | other source or prompt files | an automatic `review-4r` pass (no scope question) with the fitting lenses: R3, plus R1 for security/delivery paths, R4 for data/concurrency paths, and R5 Rendering for UI files (`.vue`, `.tsx`, `.jsx`, `.svelte`, `.astro`, styles, `.html`); R2 only for prompt/docs diffs or on request |
| T2 | a data, security, or contract path | automatic: one `brigadev-verify` for the whole branch plus the fitting lenses, in one parallel call |

The map also names categories by words. Security (`auth`, `permission`, `guard`, `secret`, `credential`, `crypto`, `sandbox`, `trust`, `sanitiz`, `payment`, `checkout`, `billing`, plus `.env*` files) and data (`migration`, `storage`, `persist`, `retention`, `prune`, `backup`) match anywhere in a file or folder name, since a miss would skip verify (`oauth.ts` is T2, and so is `TrustBadge.vue`: a false alarm costs one verify). Concurrency (`worker`, `queue`, `lock`, `semaphore`, `spawn`, `child`, `process`, `watchdog`) matches only where a word starts, so `jobQueue.ts` and `child-events.ts` count but `Clock.vue` does not, and never in UI files. Framework build configs (`nuxt.config.*`, `vite.config.*`, ...) are delivery. Tests, fixtures, snapshots, stories, and `e2e/` and `cypress/` folders never raise the tier, except `.env*` files.

After a T1 or T2 review come at most `review.maxRounds` revise rounds (default 2). Each round fixes the introduced or worsened blockers plus at most five defect WARNINGs in the same files, proves each fix with a repro test that `check` sees fail, then pass, and re-reviews only the lenses whose findings were fixed. It stops when clean or out of rounds; what is left becomes one **Needs your decision** before the PR. Advisories never start a round, and nothing is reviewed per commit. You can skip the review by saying so (the PR's Risk line says it was skipped), and a review you ask for runs at any time.

Verify runs once per branch, not per unit, and each run is recorded in the evidence log. A second branch verify on the same source tree is refused, and on a changed tree it asks. Blocker fixes are proven with a repro test that `check` sees fail, then pass. A recheck is allowed only for security or data blockers: at most one, launched with `recheck <ids>` in the reason, on the `brigadev-verify-recheck` profile route when the profile has one. Each revise round is one correction batch: the blockers plus at most five defect WARNINGs in the same files; the rest go to Follow-ups.

`gh pr create` asks, in every mode, when a branch that commits source has no passing full-suite run on the committed HEAD ([evidence-gate.md](evidence-gate.md)), a T2 branch has no verify run, or the latest verify's blockers have no fail-then-pass test run after it; this joins the PR confirmation, which every PR creation gets in every mode. Without a UI it blocks. If the facts cannot be read (an unreadable evidence log, git failing) it asks too; outside git or on a detached HEAD the gate does not run.
