<div align="center">

# brigadev

**An opinionated harness for the Pi coding agent: one accountable orchestrator, focused subagents, and a guard in front of everything that leaves your machine.**

brigadev is a [Pi](https://pi.dev) package for a disciplined development loop. The parent session
owns the outcome; a few focused subagents explore, write, verify and review with per-agent model
routing; an evidence gate stands in front of every pull request, and a safety guard asks before
anything destructive, published or pushed. It adds no UI beyond a branded startup header, a status bar, a
todo list and two read-only viewers (changes, agents).

[![test](https://github.com/webbegg/brigadev/actions/workflows/test.yml/badge.svg)](https://github.com/webbegg/brigadev/actions/workflows/test.yml)
![Node >= 22.19](https://img.shields.io/badge/node-%3E%3D22.19-green)
![macOS and Linux](https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey)
![status: pre-1.0](https://img.shields.io/badge/status-pre--1.0-yellow)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

<img src="docs/images/brigadev-startup.png" alt="brigadev starting in Pi: the branded header, the loaded skills, prompts and extensions, and the status bar with model, context and usage" width="820">

</div>

> [!NOTE]
> brigadev is pre-1.0 (version 0.33.2) and changes often; commands, settings and agent names can
> still move between versions. See [CHANGELOG.md](CHANGELOG.md). The durable ticket runner in
> [`runner/`](runner/README.md) is experimental and built on a Pi package that is itself
> experimental.

## Why use brigadev

A coding agent left to itself edits before it understands, calls work done before the tests ran,
and runs whatever command it thinks of. brigadev puts a fixed loop and a few hard gates around Pi
so that the agent asks, explores, tests first, checks, and only then hands you a branch.

- **One accountable orchestrator.** The parent session follows one loop (ask, explore, test
  first, check, verify, commit) from [`assets/orchestrator.md`](assets/orchestrator.md), and
  every close ends with `Done:`, `Tests:`, `Risk:` and an `Outcome:`.
- **Focused subagents with model routing.** Explore, write, verify, reproduce, analyze and review
  each run in their own Pi process. A profile maps the orchestrator and each agent to a model and
  thinking level, so cheap work runs on a cheap model.
- **Evidence before a pull request.** Test runs are recorded against the exact working tree.
  `gh pr create` asks until a passing full-suite run exists for the committed HEAD, and high-risk
  branches also need an independent verify.
- **A guard that asks.** Destructive, publish, privileged and dependency commands, writes outside
  the project, secret files and protected paths always ask; every push and PR creation asks too,
  in both permission modes. Subagents never wait on a person: what would ask is denied.
- **Cost you can see.** `/brigadev:cost` shows the session's cost by model and agent, the cache
  hit rate and subscription usage windows; `/brigadev:stats` reads Pi's session logs for cost by
  phase, gate blocks and outcomes over time.
- **Review that scales with risk.** A path-based risk tier decides whether a branch gets no
  review, the 4R lenses (Risk, Readability, Reliability, Resilience, plus Rendering for UI), or a
  verify as well, with a bounded number of revise rounds.

## What it looks like

brigadev runs inside Pi's terminal UI. The screenshot above is the startup screen: the branded
header, what got loaded, and a status bar with the model, context use and subscription usage.
These are the commands you use most, typed in a Pi session:

```text
/brigadev:status                 # version, paths, repo docs folder: is it loaded?
/brigadev:start                  # pick a workflow: issue, feature, bug fix, docs, PR feedback, ... (or alt+w)
/brigadev:grill <topic>          # plan a feature one question at a time, then /brigadev:ready
/brigadev:mode yolo              # fewer questions; pushes, PRs and destructive commands still ask
/brigadev:profile use economy    # route subagents to cheaper models for this session
/brigadev:changes                # uncommitted files and diffs (or alt+g)
/brigadev:runs                   # every subagent run with its thread (or alt+a)
/brigadev:cost                   # what this session cost, by model and agent
```

The full list is under [Commands](#commands).

## Quick start

You need [Pi](https://pi.dev) and Node.js 22.19 or later (Pi runs the TypeScript directly; there
is no build step).

Install the `brigadev` command, which opens Pi with brigadev loaded without adding it to any
`settings.json` (macOS and Linux):

```sh
npm i -g brigadev

brigadev            # its own Pi home, ~/.brigadev/.launcher/agent: sign in there with /login
brigadev --link     # your Pi home (~/.pi/agent): its sign-ins, models and chats
brigadev -p "..."   # any other argument goes to Pi unchanged
```

Home selection, `brigadev home` and resuming sessions are in
[docs/configuration.md](docs/configuration.md#the-brigadev-command).

Or install it as a Pi package, so plain `pi` loads it:

```sh
pi install npm:brigadev      # in every session
pi install -l npm:brigadev   # or only in the current project
```

To update, run `npm i -g brigadev` again, or `pi update npm:brigadev`. To follow `main` instead of the
releases, install from GitHub: `npm i -g github:webbegg/brigadev` or
`pi install git:github.com/webbegg/brigadev`.

> [!NOTE]
> Before 0.33.0 the repository was `webbegg/brigadev-pi-harness` and the package `brigadev-harness`.
> GitHub redirects the old URL, so existing installs keep updating. To move to the new names:
> `npm rm -g brigadev-harness && npm i -g brigadev` (both packages install the `brigadev`
> command, so remove the old one first), and
> `pi remove git:github.com/webbegg/brigadev-pi-harness && pi install npm:brigadev`.

From a checkout, `pi -e .` tries it for one session, `pi install "$PWD"` loads it in place,
and `npm link` installs the `brigadev` command from it.

Check it loaded with `/brigadev:status`, and run `/brigadev:doctor` if something looks off.

## How it works

### The loop

| Step | What happens | Mechanism |
| --- | --- | --- |
| 1. Ask | Questions and reviews stay read-only until you ask for a change; real design forks get one question with a recommended option. | `assets/orchestrator.md`, `ask_user_choice` |
| 2. Explore | One batch of `read`, `grep`, `find`, `ls` in the parent; a `brigadev-explore` subagent only when that does not settle it. | built-in tools, `subagent` |
| 3. Test first | RED, minimal change, GREEN; bugs follow a diagnosis routine. | `assets/diagnosis.md`, `brigadev-worker` for parallel writers |
| 4. Check | The focused test, then the suite, through one tool that returns a compact result and records evidence. It adds one line when a run shows no progress: the same result on unchanged code, or the same failing tests after 3 edits. | `check` tool, evidence log |
| 5. Verify | A path-based risk tier (shown by `check`) decides the checks: T2 (data, security, contract) branches get one independent `brigadev-verify` before the PR; blocker fixes are proven by a repro test RED→GREEN. | `subagent`, `Risk: <category>` line |
| 6. Commit / PR | Each finished unit is committed on a `type/description` branch; push, PR and merge go through the guard. Before the PR a T1 or T2 branch gets `brigadev-review` automatically with the tier's lenses, then at most `review.maxRounds` revise rounds; it also runs on request ([review tiers](docs/configuration.md#review-tiers)). | `brigadev-branch-pr`, `brigadev-review` |

### Workflows and planning

Large multi-session work gets one feature document in the repo docs folder (`/track`); small work leaves no artifacts. A long session compacts itself (see [Configuration](#configuration)). Start a day-to-day task from `alt+w` or `/brigadev:start`: a GitHub issue (read, typed as bug, feature, docs, or refactor with a confidence, then worked in that lane), feature, ticket, bug fix, docs change, refactor, my PRs' feedback, or a team PR review. Bugs show a `Reproduced:` block before any source edit; features (except quick changes) an `Analysis:` block with a probe that fails on the current code; with "Plan first", the grill's feature document stands in for it. PR bodies carry a `Review depth` (glance, focused, deep, from the tier) and side-effect, performance, and backward-compatibility ratings. The workflow definitions are in [`assets/workflows/`](assets/workflows).

Plan a feature by grilling: `/brigadev:grill <topic>`, or "Plan first" in the feature, issue, and ticket workflows. The agent explores, then asks one question at a time (a dialog with the options, each one's tradeoff, and its recommendation) and writes each answer into the feature document as a decision citing its question, `- D3: … (q3, q4)`. Then it proposes the specs and the tasks, which you accept or change, runs the plan review loop, and tells you to approve with `/brigadev:ready`. "Plan first" runs the quick grill: the agent settles what the code, docs, and request answer (each decision says why), asks only the forks it cannot settle (often none), and writes the specs and tasks without asking you to accept them. Tired of approving? On the first clean plan of a session, brigadev offers auto-approve (This session / Always / No): code then approves each clean plan and the agent builds it right away; plans with `(allow)` decisions still wait for `/brigadev:ready`, and `/brigadev:autoapprove` changes it. The feature document is the grill's only state: `/brigadev:grill <doc>` resumes one where it stopped. The ideas come from [mattpocock/skills](https://github.com/mattpocock/skills) `grill-with-docs` and [jasonku09/grill-with-ui](https://github.com/jasonku09/grill-with-ui); the text is brigadev's own (`assets/grill.md`).

Every close ends with an `Outcome:`: **success** (the work shipped as asked), **flawed** (the agent produced the wrong thing: fix the prompt, the context, or add an eval case), **blocked** (the environment lacked something: a credential, a service, a dependency), or **manual** (a boundary drawn on purpose that a person handles).

### Safety

- **Modes:** `NORMAL` (default) and `YOLO`, switched with `/brigadev:mode`. The mode is announced
  as a context message, never written into the system prompt, so switching keeps the prompt cache.
- **Always asks, in both modes:** destructive commands (`rm -rf dir`, `git reset --hard`, force
  push), publish (`npm publish`, `gh pr merge`), privileged (`sudo`, `curl | sh`), dependency
  installs, writes outside the project, secret files, and protected paths (`.git/hooks`, shell rc
  files, `~/.pi`), including a shell command that writes a protected path by name. Catastrophic
  commands (`rm -rf ~`, `mkfs`) are blocked. Every push and PR creation asks too, including MCP
  tools that open a PR, merge or push: no code leaves your machine without your yes. So does a
  commit or push that skips git hooks (`--no-verify`, `HUSKY=0`, `core.hooksPath`, ...). NORMAL
  also asks before issue writes and commits on the default branch; YOLO runs them. Without a UI,
  "ask" means block.
- **Evidence gate (at the PR):** commits are never gated. `gh pr create` on a branch that commits
  source asks until a passing full-suite run is recorded for the committed HEAD; docs-only edits
  after the run do not invalidate it. The same gate asks for a `brigadev-verify` run on T2
  branches and a RED→GREEN test after verify blockers, and it asks instead of passing when it
  cannot read the facts.
- **Subagents** never wait on a person: the guard denies what would need confirmation, and
  writers are held to their allowed edit surfaces.

Details: [docs/safety.md](docs/safety.md), [docs/evidence-gate.md](docs/evidence-gate.md).

### Subagents and model routing

The `subagent` tool runs an agent in its own `pi --mode json` process, synchronously, at most 4
at once (`tasks[]` runs up to 8 in parallel). Every launch needs a `reason`.

| Agent | What it does |
| --- | --- |
| `brigadev-explore` | Read-only exploration |
| `brigadev-worker` | Bounded writer; needs narrow `allowedEditSurfaces`, and parallel writers must be disjoint |
| `brigadev-verify` | Independent verifier for high-risk changes; needs `Risk: <category>` |
| `brigadev-plan-review` | Independent review of one exact version of a plan before approval (P0–P3) |
| `review-4r` | One pass over a frozen diff with the 4R lenses, plus R5 Rendering when UI files change |
| `brigadev-reproduce` | Bug lane: writes one failing test that shows the reported symptom; never fixes |
| `brigadev-analyze` | Feature lane, read-only: a probe that fails on the current code, numbered specs, backward compatibility |

Children return a compact result (verdicts, blockers, paths); the full one is saved under
`~/.brigadev/<repo>/runs/<runId>/`. A stall watchdog stops a silent child. A profile maps the
orchestrator and each agent to a model and thinking level:

```text
/brigadev:profile init                 # add economy / balanced / deep
/brigadev:profile use economy          # this session only
/brigadev:profile default balanced     # default for new sessions
/brigadev:profile set economy brigadev-worker claude-sonnet-5-5 high
```

Per field, a launch resolves: session profile, default profile, agent frontmatter, then the
session's model. More in [docs/subagents.md](docs/subagents.md).

### Workflow events and T3 Code

The extensions publish their state (the inferred loop phase, todos and check results, subagent
tasks, guard decisions and the permission mode) as snapshots on typed `brigadev:*` channels on
`pi.events` ([lib/bus.ts](lib/bus.ts)). The bus is outbound only: nothing on it changes what the
agent does. It feeds the optional [T3 Code add-on](t3/README.md) and, when it is installed,
[pi-agent-dashboard](https://github.com/BlackBeltTechnology/pi-agent-dashboard).

The harness runs in T3 Code as it is: T3 drives Pi over RPC, so guard confirmations show as T3
approvals and `ask_user_choice` as a T3 question. The add-on in [`t3/`](t3/README.md) adds status
chips and a prompt section that settles where brigadev's and T3's rules overlap.

### Commands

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
| `/brigadev:ready [feature-doc]` | Ready gate of a plan (runnable tickets; specs resolved, checked, and covered; a clean `brigadev-plan-review` of this version). When it fails, the checklist. When it passes, one summary line of this exact version (title, path, fingerprint, spec and ticket counts, the review's counts) and each `(allow)` decision whole, then one confirm; yes writes the `Approved:` receipt, which the runner's `start` requires. The agent tells you when a plan's review is clean. Only you can approve, by this confirm or the auto-approve you turned on: the guard blocks the agent from writing the line |
| `/brigadev:autoapprove [on\|off\|always\|never\|status]` | Auto-approve of clean plans: `on`/`off` for this session, `always`/`never` for every session (`plans.autoApprove`), `status` shows both. With it on, code approves a plan whose review is clean (the Log says `auto-approve`) and the agent builds it; plans with `(allow)` decisions still need `/brigadev:ready`. Offered on the first clean plan of a session |
| `/brigadev:retro <runId>` | Close a subagent run with its outcome (success, flawed, blocked, manual); flawed drafts an eval case after a confirm |
| `/brigadev:ps` | Background processes started with `bg_start` |
| `/brigadev:pr` | The current branch's pull request (needs `gh`) |
| `/brigadev:yolo-dir` | Folders where writes run without asking |
| `/track`, `/review` | Force feature-document tracking; 4R review of a frozen change |

Also: `/brigadev:agents`, `/brigadev:harness on|off`, `/brigadev:ui footer|header on|off` (the status bar or the startup header); `ctrl+shift+t` and `ctrl+shift+a` collapse the todo and agents cards.

### Configuration

`brigadev.json` in the agent folder (all keys optional). That folder is `~/.pi/agent` (or
`PI_CODING_AGENT_DIR`) for plain `pi`, and the launcher's home, `~/.brigadev/.launcher/agent`
by default, under the `brigadev` command (`brigadev home` prints it):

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

Profiles live in `brigadev-profiles.json` in the same folder. The repo docs folder (feature
documents, evidence, runs) is `~/.brigadev/<repo>/`, outside the project; `BRIGADEV_HOME` moves
it and the launcher's home. A new launcher home gets a `settings.json` that turns off Pi's
`llama.cpp` and `tool-search` built-ins. Paths, environment variables, extra risk paths and
agent overrides: [docs/configuration.md](docs/configuration.md).

### What's inside

| Path | What it holds |
| --- | --- |
| [`extensions/`](extensions) | The Pi extensions listed in `package.json`: orchestrator, guard, evidence, subagents, cost, profiles, check, and the rest; thin adapters over the Pi API |
| [`lib/`](lib) | Pure logic the extensions and the runner share: command classifier, guard rules, evidence, risk map, model routing, plan gate |
| [`assets/`](assets) | The orchestrator prompt and its lazy files, the agent definitions and their output schemas, the workflows |
| [`skills/`](skills) | Delivery skills: branch and PR, review, issue creation, comment writing |
| [`prompts/`](prompts) | The `/track` and `/review` prompts |
| [`bin/brigadev.mjs`](bin/brigadev.mjs) | The standalone `brigadev` command |
| [`runner/`](runner/README.md) | *Experimental.* A headless, durable ticket runner on `@earendil-works/pi-durable`; the runner is a private package, run from its folder |
| [`t3/`](t3/README.md) | *Optional.* The T3 Code add-on |
| [`evals/`](evals) | Agent eval cases: a task, a fixture and assertions on the structured result |
| [`tests/`](tests) | The harness's tests, with stubs for the Pi packages |
| [`docs/`](docs) | Reference documentation |

## Testing

```sh
npm test                    # node --test tests/*.test.ts t3/tests/*.test.ts; needs no install
npm run typecheck:install   # pinned TypeScript and Pi types, not saved as dependencies
(cd runner && npm ci)
npm run typecheck           # strict tsc on the harness and the runner
npm run eval -- [agent] [--model provider/id] [--pass-env NAME,...]   # agent evals: real model calls, not part of npm test
(cd runner && npm test)     # the runner's tests
```

The Pi packages are peer dependencies, so the tests answer them with stubs in
`tests/helpers/pi-stubs` and need no install. Several tests create scratch git repositories and
commits, so git needs a `user.name` and `user.email`. Evals call a model and are described in
[docs/subagents.md](docs/subagents.md#evals).

## Status and platforms

- **Pre-1.0.** Commands, settings and agent names change as the workflow does; the
  [CHANGELOG](CHANGELOG.md) records each change.
- **macOS and Linux.** It is developed on macOS. CI runs the tests on Ubuntu with Node 22 and 24,
  plus the typecheck and the runner's tests. The `brigadev` command supports macOS and Linux only.
- **On npm.** Releases are published as [`brigadev`](https://www.npmjs.com/package/brigadev);
  GitHub installs follow `main`. See the Quick start.

### Known limits

- The guard recognizes executable command forms; it is not a sandbox. Aliases, scripts and
  obfuscated commands can slip past the classifier and the PR gate, and a shell write to a
  protected path is seen only when the command names the file (`~/` or `$HOME/` included; not
  through another variable, a script, or `node -e`).
- Skipped git hooks are caught only in the forms the guard knows. Not caught: a hook variable
  exported in an earlier command or a shell rc file, a git alias, a script, or `node -e`; a
  `core.hooksPath` written into a config file by an edit (`.git/config` itself is protected); and
  `git merge --no-verify` or `git am --no-verify`.
- Edit surfaces for `bash` are best effort (literal paths only); a writer's changes outside its
  surfaces are reported after the call, not reverted.
- A read-only child can still write through `bash`.
- Subagent runs live in the running Pi process: a finished run cannot be resumed, only read from
  its saved folder (kept 14 days, at most 200).
- No classifier-based "auto" permission mode.
- The loop phase on the bus is a guess from tool activity. Credentials in commands are masked
  before they reach the bus; this is a best-effort filter.
- `pi-claude-bridge` runs your Claude Code hooks inside Pi turns: see
  [docs/claude-bridge.md](docs/claude-bridge.md).

## Documentation

- [docs/configuration.md](docs/configuration.md): `brigadev.json`, paths, variables, the `brigadev` command, review tiers
- [docs/safety.md](docs/safety.md): the guard, permission modes, session grants, protected paths
- [docs/evidence-gate.md](docs/evidence-gate.md): what counts as evidence and what the PR gate checks
- [docs/subagents.md](docs/subagents.md): the agents, evals, overrides, profiles and cost
- [docs/claude-bridge.md](docs/claude-bridge.md): Claude Code hooks under `pi-claude-bridge`
- [runner/README.md](runner/README.md): the durable ticket runner and its containment
- [t3/README.md](t3/README.md): the T3 Code add-on
- [CHANGELOG.md](CHANGELOG.md): what changed in each version

## Contributing

brigadev is a personal project. Issues are welcome: bug reports, feature requests and questions.
Pull requests from outside are not accepted (only collaborators can open them), so if you have a
fix in mind, describe it in an issue. [CONTRIBUTING.md](CONTRIBUTING.md) says how to file a good
one. Security reports go through [SECURITY.md](SECURITY.md), not public issues.

## License

[MIT](LICENSE) © 2026 Marcos Juan. brigadev includes material adapted from
[gentle-shell](https://github.com/Gentleman-Programming/gentle-shell) and Pi's subagent example;
credits and their license notices are in [NOTICE.md](NOTICE.md).

## Acknowledgements

brigadev runs on [Pi](https://pi.dev) by Earendil Works, and its subagent runner is adapted from
Pi's `examples/extensions/subagent`. Its workflow design (the ODD loop, task sizing, the
high-risk list, agent roles, the 4R lenses and the delivery skills) is rewritten and simplified
from [gentle-shell](https://github.com/Gentleman-Programming/gentle-shell) by Gentleman
Programming. The grill borrows ideas from [mattpocock/skills](https://github.com/mattpocock/skills)
and [jasonku09/grill-with-ui](https://github.com/jasonku09/grill-with-ui). The runner is built on
[`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable).
