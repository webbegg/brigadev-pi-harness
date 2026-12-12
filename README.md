# brigadev-harness

An opinionated [Pi](https://pi.dev) package for a disciplined development loop: one accountable orchestrator in the parent session, a few focused subagents with per-agent model routing, an evidence gate in front of every pull request, and a safety guard. It adds no UI beyond a branded startup header, a status bar, a todo list, and two read-only viewers (changes, agents).

## Install

```bash
# Try it for one session
pi -e /path/to/brigadev-harness

# Install for every session (local path, loaded in place)
pi install /path/to/brigadev-harness

# Project-only
pi install -l /path/to/brigadev-harness
```

Or use the standalone `brigadev` command, which opens Pi with brigadev loaded without adding it to any `settings.json` (macOS and Linux):

```bash
npm i -g github:webbegg/brigadev-pi-harness   # or, from a checkout: npm link

brigadev            # its own Pi home, ~/.brigadev/.launcher/agent: sign in there with /login
brigadev --link     # your pi home (~/.pi/agent): its sign-ins, models, and chats
brigadev -p "..."   # any other argument goes to Pi unchanged
```

Home selection, `brigadev home`, and resuming sessions: [Configuration](docs/configuration.md#the-brigadev-command).

Check it loaded: `/brigadev:status`. Run `/brigadev:doctor` if something looks off.

## The loop

| Step | What happens | Mechanism |
| --- | --- | --- |
| 1. Ask | Questions and reviews stay read-only until you ask for a change; real design forks get one question with a recommended option. | `assets/orchestrator.md`, `ask_user_choice` |
| 2. Explore | One batch of `read`, `grep`, `find`, `ls` in the parent; a `brigadev-explore` subagent only when that does not settle it. | built-in tools, `subagent` |
| 3. Test first | RED, minimal change, GREEN; bugs follow a diagnosis routine. | `assets/diagnosis.md`, `brigadev-worker` for parallel writers |
| 4. Check | The focused test, then the suite, through one tool that returns a compact result and records evidence. It adds one line when a run shows no progress: the same result on unchanged code, or the same failing tests after 3 edits. | `check` tool, evidence log |
| 5. Verify | A path-based risk tier (shown by `check`) decides the checks: T2 (data, security, contract) branches get one independent `brigadev-verify` before the PR; blocker fixes are proven by a repro test RED→GREEN. | `subagent`, `Risk: <category>` line |
| 6. Commit / PR | Each finished unit is committed on a `type/description` branch; push, PR, and merge go through the guard. Before the PR a T1 or T2 branch gets `brigadev-review` automatically with the tier's lenses, then at most `review.maxRounds` revise rounds; it also runs on request ([review tiers](docs/configuration.md#review-tiers)). | `brigadev-branch-pr`, `brigadev-review` |

Large multi-session work gets one feature document in the repo docs folder (`/track`); small work leaves no artifacts. A long session compacts itself (see Configuration). Start a day-to-day task from `alt+w` or `/brigadev:start`: a GitHub issue (read, typed as bug, feature, docs, or refactor with a confidence, then worked in that lane), feature, ticket, bug fix, docs change, refactor, my PRs' feedback, or a team PR review. Bugs show a `Reproduced:` block before any source edit; features (except quick changes) an `Analysis:` block with a probe that fails on the current code; with "Plan first", the grill's feature document stands in for it. PR bodies carry a `Review depth` (glance, focused, deep, from the tier) and side-effect, performance, and backward-compatibility ratings.

Plan a feature by grilling: `/brigadev:grill <topic>`, or "Plan first" in the feature, issue, and ticket workflows. The agent explores, then asks one question at a time (a dialog with the options, each one's tradeoff, and its recommendation) and writes each answer into the feature document as a decision citing its question, `- D3: … (q3, q4)`. Then it proposes the specs and the tasks, which you accept or change, runs the plan review loop, and tells you to approve with `/brigadev:ready`. "Plan first" runs the quick grill: the agent settles what the code, docs, and request answer (each decision says why), asks only the forks it cannot settle (often none), and writes the specs and tasks without asking you to accept them. Tired of approving? On the first clean plan of a session, brigadev offers auto-approve (This session / Always / No): code then approves each clean plan and the agent builds it right away; plans with `(allow)` decisions still wait for `/brigadev:ready`, and `/brigadev:autoapprove` changes it. The feature document is the grill's only state: `/brigadev:grill <doc>` resumes one where it stopped. The ideas come from [mattpocock/skills](https://github.com/mattpocock/skills) `grill-with-docs` and [jasonku09/grill-with-ui](https://github.com/jasonku09/grill-with-ui); the text is brigadev's own (`assets/grill.md`).

Every close ends with an `Outcome:`: **success** (the work shipped as asked), **flawed** (the agent produced the wrong thing: fix the prompt, the context, or add an eval case), **blocked** (the environment lacked something: a credential, a service, a dependency), or **manual** (a boundary drawn on purpose that a person handles).

## Safety

- **Modes:** `NORMAL` (default) and `YOLO`, switched with `/brigadev:mode`. The mode is announced as a context message, never written into the system prompt, so switching keeps the prompt cache.
- **Always asks, in both modes:** destructive commands (`rm -rf dir`, `git reset --hard`, force push), publish (`npm publish`, `gh pr merge`), privileged (`sudo`, `curl | sh`), dependency installs, writes outside the project, secret files, and protected paths (`.git/hooks`, shell rc files, `~/.pi`), including a shell command that writes a protected path by name (`> ~/.pi/agent/brigadev.json`, `tee -a ~/.zshrc`; no session yes covers it). Catastrophic commands (`rm -rf ~`, `mkfs`) are blocked. Every push and PR creation asks too, in both modes (`git push`, `git subtree push`, `gh repo create --push`, `gh pr create`/`new`, a PR opened through `gh api`, and MCP tools that open a PR, merge, or push, such as T3 Code's or GitHub's): no code leaves your machine without your yes. So does a commit or push that skips git hooks, on any branch and in both modes (`--no-verify`, `git commit -n`, `-c core.hooksPath=…`, `HUSKY=0`, `SKIP=…`, `LEFTHOOK=0`, `GIT_CONFIG_*` variables), and a `git config` that sets or removes `core.hooksPath` or an include; the runner blocks them for its worker. NORMAL also asks before issue writes and commits on the default branch; YOLO runs them. Without a UI, "ask" means block.
- **Evidence gate (at the PR):** commits are never gated. `gh pr create` on a branch that commits source asks (and blocks without a UI) until a passing full-suite run is recorded for the committed HEAD; docs-only edits after the run do not invalidate it. The same gate asks for a `brigadev-verify` run on T2 branches and a RED→GREEN test after verify blockers, and it asks instead of passing when it cannot read the facts. Only you can open the PR past it, in the dialog.
- **Subagents** never wait on a person: the guard denies what would need confirmation, and writers are held to their allowed edit surfaces.

Details: [docs/safety.md](docs/safety.md), [docs/evidence-gate.md](docs/evidence-gate.md).

## Subagents and model routing

The `subagent` tool runs an agent in its own `pi --mode json` process, synchronously, at most 4 at once (`tasks[]` runs up to 8 in parallel). Every launch needs a `reason`. Agents:

- `brigadev-explore`: read-only exploration.
- `brigadev-worker`: bounded writer; needs narrow `allowedEditSurfaces`, parallel writers must be disjoint.
- `brigadev-verify`: independent verifier for high-risk changes; needs `Risk: <category>`; works with or without a feature document.
- `brigadev-plan-review`: independent review of one exact version of a plan before approval (spec, plan, and coverage lenses; P0–P3). Needs `featureDoc`, a plan in the repo docs `tasks/`; code writes its task and records its result as the plan's `Reviewed:` line.
- `review-4r`: one pass over a frozen diff with the four lenses (Risk, Readability, Reliability, Resilience) and R5 Rendering when UI files change, plus side-effect, performance, and backward-compatibility ratings.
- `brigadev-reproduce`: bug lane; writes one failing test that shows the reported symptom (test paths only), or reports what was tried. Never fixes.
- `brigadev-analyze`: feature lane, read-only; a probe that fails on the current code, numbered specs, docs scope, backward compatibility.

Children return a compact result (verdicts, blockers, paths) and the full one is saved under `~/.brigadev/<repo>/runs/<runId>/`. A stall watchdog stops a silent child.

A profile maps the orchestrator and each agent to a model and thinking level:

```bash
/brigadev:profile init                 # add economy / balanced / deep
/brigadev:profile use economy          # this session only
/brigadev:profile default balanced     # default for new sessions
/brigadev:profile set economy brigadev-worker claude-sonnet-5-5 high
```

Per field, a launch resolves: session profile, default profile, agent frontmatter, then the session's model. More in [docs/subagents.md](docs/subagents.md).

## Commands

| Command | Purpose |
| --- | --- |
| `/brigadev:status` | Version, paths, repo docs folder |
| `/brigadev:doctor` | Diagnostics and warnings (competing tools, large tool definitions, bridge hooks) |
| `/brigadev:mode [normal\|yolo\|default <mode>\|status]` | Permission mode for this session or the default |
| `/brigadev:codemode [on\|off]` | Pi's `codemode` tool in the parent session, on by default; saved for new sessions |
| `alt+w`, `/brigadev:start [workflow]` | Workflow menu |
| `/brigadev:profile …` | Model routing profiles |
| `/brigadev:cost` | Session cost by model and agent, cache hit rate, subscription usage windows |
| `/brigadev:stats [all\|<N>d]` | Cost by phase, context percentiles, cache rebuilds, gate blocks, outcomes (the close line's `Outcome:`, per workflow) and failed subagent runs per agent, from Pi's session logs |
| `alt+g`, `/brigadev:changes` | Uncommitted files and diffs (read-only) |
| `alt+a`, `/brigadev:runs` | Agents viewer: every subagent run with its thread (read-only) |
| `/brigadev:grill <topic>` | Plan a feature by grilling (the full grill): one question at a time, then accept its specs and tasks; a feature document's name resumes it |
| `/brigadev:ready [feature-doc]` | Ready gate of a plan (runnable tickets; specs resolved, checked, and covered; a clean `brigadev-plan-review` of this version). When it fails, the checklist. When it passes, one summary line of this exact version (title, path, fingerprint, spec and ticket counts, the review's counts) and each `(allow)` decision whole, then one confirm; yes writes the `Approved:` receipt, which `brigadev-runner start` requires. The agent tells you when a plan's review is clean. Only you can approve, by this confirm or the auto-approve you turned on: the guard blocks the agent from writing the line |
| `/brigadev:autoapprove [on\|off\|always\|never\|status]` | Auto-approve of clean plans: `on`/`off` for this session, `always`/`never` for every session (`plans.autoApprove`), `status` shows both. With it on, code approves a plan whose review is clean (the Log says `auto-approve`) and the agent builds it; plans with `(allow)` decisions still need `/brigadev:ready`. Offered on the first clean plan of a session |
| `/brigadev:retro <runId>` | Close a subagent run with its outcome (success, flawed, blocked, manual); flawed drafts an eval case after a confirm |
| `/brigadev:ps` | Background processes started with `bg_start` |
| `/brigadev:pr` | The current branch's pull request (needs `gh`) |
| `/brigadev:yolo-dir` | Folders where writes run without asking |
| `/track`, `/review` | Force feature-document tracking; 4R review of a frozen change |

Also: `/brigadev:agents`, `/brigadev:harness on|off`, `/brigadev:ui footer|header on|off` (the status bar or the startup header); `ctrl+shift+t` and `ctrl+shift+a` collapse the todo and agents cards.

## Configuration

`~/.pi/agent/brigadev.json` (all keys optional):

| Key | Meaning |
| --- | --- |
| `defaultMode` | `normal` (default) or `yolo` for new sessions |
| `secureYoloDirs` | Folders outside the project where the parent's `write`/`edit` skip the question (`/brigadev:yolo-dir`) |
| `plans.autoApprove` | `true` auto-approves clean plans in every session, `false` never offers it; absent: offered on the first clean plan (`/brigadev:autoapprove`) |
| `codemode` | `false` stops the harness from enabling Pi's `codemode` tool in the parent session (`/brigadev:codemode`) |
| `bridgePricing` | `false` stops pricing zero-cost `claude-bridge` turns at the API list price |
| `ui.footer`, `ui.header`, `ui.compactTools` | `false` turns off the status bar, the startup header (Pi's own comes back), or the one-line tool rows |
| `check.test` | Test command for the `check` tool; detected from the project when absent |
| `review.maxRounds` | Revise rounds after the review before the PR: an integer 0–5, default 2 |
| `context.enabled`, `context.compactAt`, `context.idleCompactMinutes`, `context.idleCompactMin` | Automatic compaction: at 160,000 tokens at a turn boundary, or on a request after 60 idle minutes with at least 100,000 tokens; `enabled: false` turns it off |

Profiles live in `~/.pi/agent/brigadev-profiles.json`. Paths, environment variables, and agent overrides: [docs/configuration.md](docs/configuration.md).

## Workflow events

The extensions publish their state as snapshots on the brigadev bus, which is typed `brigadev:*` channels on `pi.events` ([lib/bus.ts](lib/bus.ts)). The bus is outbound only: nothing on it changes what the agent does.

- the loop phase, inferred from tool activity and labeled as inferred;
- todos and check results;
- subagent tasks;
- guard decisions and the permission mode.

The channels feed the [T3 Code add-on](#t3-code) and, when it is installed, [pi-agent-dashboard](https://github.com/BlackBeltTechnology/pi-agent-dashboard): they are declared for the dashboard's event forwarding, along with a loop breadcrumb and footer segments. Its own prompt bus shows guard dialogs.

## T3 Code

The harness runs in T3 Code as it is: T3 drives Pi over RPC, so guard confirmations show as T3 approvals and `ask_user_choice` as a T3 question. The optional add-on in [t3/](t3/README.md) adds status chips for the loop and a prompt section that settles where brigadev's and T3's rules overlap. The harness never depends on it.

## Development

```bash
npm test   # node --test tests/*.test.ts t3/tests/*.test.ts; no build step (Node >= 22.19 runs TypeScript directly)
npm run typecheck:install && (cd runner && npm ci) && npm run typecheck   # strict tsc on the harness and the runner (pinned TypeScript and Pi types, not saved as dependencies; the tests need none of them)
npm run eval -- [agent] [--model provider/id] [--pass-env NAME,...]   # agent evals in evals/<agent>/<case>/: real model calls, not part of npm test; children get an allowlisted env (docs/subagents.md)
```

Pure logic lives in `lib/` and is covered by `tests/`; extensions in `extensions/` are thin adapters over the Pi API. Agent evals (a task, a fixture, and assertions on the structured result) are described in [docs/subagents.md](docs/subagents.md#evals).

## Known limits

- The guard recognizes executable command forms; it is not a sandbox. Aliases, scripts, and obfuscated commands can slip past the classifier and the PR gate, and a shell write to a protected path is seen only when the command names the file (`~/` or `$HOME/` included; not through another variable, a script, or `node -e`).
- Skipped git hooks are caught only in the forms above. Not caught: a hook variable exported in an earlier command or a shell rc file, a git alias, a script, or `node -e`; a `core.hooksPath` written into a config file by an edit (`.git/config` itself is protected); and `git merge --no-verify` or `git am --no-verify`.
- Edit surfaces for `bash` are best effort (literal paths only); a writer's changes outside its surfaces are reported after the call, not reverted.
- A read-only child can still write through `bash`.
- Subagent runs live in the running Pi process: a finished run cannot be resumed, only read from its saved folder (kept 14 days, at most 200).
- No classifier-based "auto" permission mode.
- The loop phase on the bus is a guess from tool activity. Credentials in commands (URLs with a password, `Authorization` headers, token-like strings, password flags) are masked before they reach the bus; this is a best-effort filter.
- `pi-claude-bridge` runs your Claude Code hooks inside Pi turns: see [docs/claude-bridge.md](docs/claude-bridge.md).

## License

MIT © 2026 Marcos Juan (see `LICENSE`). brigadev-harness builds on ideas and adapted material from [gentle-shell](https://github.com/Gentleman-Programming/gentle-shell) and Pi's subagent example; credits and their license notices are in `NOTICE.md`.
