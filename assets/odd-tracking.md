# brigadev — Tracking (lazy-loaded)

Parent session only. Load for multi-session work, work waiting on something external, or work delivered in separate PRs, or when the user asks to track it. Everything else is resumable from the request and `git diff`, and gets no artifacts.

## Feature document

Create `tasks/<feature-name>.md` in the repo docs folder (never inside the project) right after exploration, without asking. Use a descriptive, filename-safe name; reuse it on resume; never overwrite another feature's document. Subagents read it by reference, so keep this order (stable first, growing log last):

1. **Header** (2–3 lines): objective, branch, delivery strategy, test runner.
2. `## Specs`: numbered `S1..Sn` requirements, constraints, and acceptance criteria with their checks. Quote the user's exact strings, error messages, commands, and examples verbatim, in the user's language. Never add requirements the user did not ask for; mark assumptions as assumptions.
3. `## Decisions` (optional): what planning settled so the build never has to: `- D1: <decision>`; an unanswered question is `- D2 (open): <question>` (it blocks ready); a command the unattended runner may run although the guard would ask is `- D3 (allow): `<exact command>` <why>`. A spec names the decisions it rests on: `- S2 [D1]: ...`. A decision a grill settled (`grill.md`) cites its questions as `(qN)` at the end of the line: `- D4: one PR (q3, q5)`.
   `## Terms` (optional, after `## Decisions`): words the plan settles, `- <term>: <definition>; avoid: <words>`.
4. `## Tasks`: one line per task: stable ID, linked `S#`, route (inline or delegated + reason), `deps:` (task IDs it needs, or `none`), `done:` (the check that proves it, a command in backticks or an observable outcome), then ` — ` and the status (`pending`, `in_progress`, `done`, `blocked`, `dropped`) with its commit or RED/GREEN evidence. A bug's RED can be its own task: a reproduce task with `done: `! <cmd>`` (passes while `<cmd>` fails: a committed failing test, no fix), then a fix task with `deps:` on it and `done: `<cmd>``. An acceptance task (`acceptance:` route) commits a spec's tests failing (`done: `! <cmd>``) before any task that implements it, and every task on its specs depends on it; the runner then locks the files it committed.
5. `## Log`: `L1` is the user's original request verbatim; later corrections verbatim with their date; then analysis, rationale, verification evidence, next step. Brief.

```markdown
# <Feature title>
Objective: <one line>. Branch: `<branch>`. Delivery: <strategy>. Tests: `<runner command>`.

## Specs
- S1: <requirement, quoting the user verbatim>. Check: <how it is verified>.

## Tasks
- T1 [S1] inline: <title> deps: none done: `<test command>` — pending
- T2 [S2] inline: <title> deps: T1 done: <observable outcome> — pending
- T3 [S3] inline: reproduce <bug> deps: none done: `! <test command>` — pending
- T4 [S3] inline: fix <bug> deps: T3 done: `<test command>` — pending

## Log
- L1 (<date>): "<original request, verbatim>"
```

- Update with targeted edits, never a whole-file rewrite. A requirement change appends its verbatim `## Log` entry, rewrites only the affected `S#`, and reopens only its linked tasks.
- Check off only observed outcomes with proof; record failed, skipped, or pending checks honestly. Obsolete tasks become `dropped` with the reason in `## Log`; tasks waiting on something outside the list become `blocked`, naming what unblocks them.
- `todo` is an optional visible view of `## Tasks` with the same IDs; the document is the only authority.

## Ready and approval

A plan the unattended runner may build passes the ready gate: every `done:` a backticked command, every ticket's `S#` under `## Specs`, every spec with a `Check:` and a ticket, no `(open)` decision, acceptance tasks first on their specs, and a clean plan review of this version. When the plan is complete, run `subagent` with `agent: brigadev-plan-review` and `featureDoc: <doc>` (code writes its task and records its result). The review first runs the gate's format checks (everything above but the review and open decisions) and refuses a plan that fails them, naming each problem: fix them and run it again. Do not ask the user between reviews: correct every P0–P2 finding in the plan (logging why), or record the decision that answers it, and review again; ask only for a product decision (`- Dn (open): <question>`) or after 3 blocking reviews in a row. On a clean review, end your turn and tell the user the plan is ready for their approval with `/brigadev:ready <doc>` (it shows a one-line summary and asks once), unless the review note says the plan was approved automatically (the user turned on `/brigadev:autoapprove`): then build it now, from its first unfinished task. Once approved, it runs with `brigadev-runner start <doc>` from a linked worktree, or "go" builds it here. Only code writes the header's `Approved:` line, from the user's `/brigadev:ready` or the auto-approve they turned on, and only a review run its `Reviewed:` line; never write or edit either. Any later change to the header, Specs, Decisions, or Tasks needs a new approval.

## Resume

Read the feature document. Reconcile requirements, code, and proof, then continue the next unfinished task. Reproduce a reported failure by running it; reading code is not reproduction.

## Close gate

Before the final answer, continue any pending task or quote the user sentence that orders the stop. One **Needs your decision** result naming the open blockers is also a valid stop.

## Delivery

Commit, PR, and slicing rules live in `brigadev-branch-pr`. When it has you choose a slicing strategy, record the choice in the header and the slice boundaries in `## Tasks`.
