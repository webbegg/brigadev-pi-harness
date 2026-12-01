# Safety guard

`extensions/guard.ts` classifies every `bash` and `bg_start` command and every `write`/`edit` of the parent session and its subagents. It recognizes executable forms; it is not a sandbox.

## Permission modes

`/brigadev:mode normal|yolo` sets the mode for this session; `/brigadev:mode default <mode>` stores `defaultMode` in `~/.pi/agent/brigadev.json`; `/brigadev:mode status` shows both. A stored mode that is neither is ignored and the session starts in NORMAL. The mode reaches the model as a context message, so the system prompt is identical in every mode.

| Command kind | normal | yolo | subagent |
| --- | --- | --- | --- |
| ordinary (`npm test`, `git status`) | run | run | run |
| `git push`, `gh pr create` (and `gh pr new`): always your approval | ask | ask | block |
| other delivery (`gh issue create`, `gh pr comment`) | ask | run | block |
| `git commit` on a feature branch | run | run | block |
| `git commit` on the default branch, on a detached HEAD, or when the default branch is unknown | ask | run | block |
| destructive (`rm -rf dir`, `git reset --hard`, `git push --force`, `DROP TABLE`; ref rewrites such as `git update-ref`) | ask | ask | block |
| publish (`npm publish`, `gh pr merge`, `gh release`) | ask | ask | block |
| privileged (`sudo`, `curl … \| sh`) | ask | ask | block |
| dependency (`npm install`, `pip install`) | ask | ask | block |
| catastrophic (`rm -rf ~`, `rm -rf /`, `mkfs`, `dd of=/dev/…`) | block | block | block |

`rm -r`/`rm -f` of temp paths is ordinary, not destructive: literal paths strictly inside `/tmp`, `/private/tmp`, or `os.tmpdir()` (also after symlinks resolve), `$TMPDIR/<path>` when the guard's `TMPDIR` is set and every mention of `TMPDIR` in the command is such a read, and a quoted `"$d"` when the command's first statement is `d=$(mktemp …) &&` (or `;`, or a newline) with a default `mktemp` (`-d`, `-q`, `-t <prefix>`; no template or `-p` folder) and every other mention of `d` is a quoted read (`"$d"`, `"$d/…"`). The variable rules are off in a command that uses `eval`, `source`/`.`, functions, aliases, `printf`, `read`, `mapfile`, `select`, `declare`/`local`/`unset`, `set`, `IFS`, or `PATH=`, and for inherited or shell variables (`PWD`, `HOME`, …). A temp root itself, globs, `..`, `$d/<path>`, and anything mixed with other targets still ask.

MCP tools that stand for these commands follow the same rows, matched by tool name (`mcp__<server>__<tool>`): `pull_request_create` and `create_pull_request` (T3 Code, GitHub) are a PR creation and run the PR gate on the session's directory; `pull_request_merge` and `merge_pull_request` are a publish; `push_files`, `create_or_update_file`, and `delete_file` are a push; PR and issue writes (`pull_request_review`, `pull_request_respond`, `pull_request_update`, `add_issue_comment`, `create_issue`, …) are other delivery. Tool names match in any casing (`createPullRequest`), and the tool is what follows the last `__`. A name Pi cut to 64 characters (it ends in `_<8 hex>`) is read as the strictest known tool its visible tail could begin, or as a PR creation when the cut fell inside the server name. Other MCP tools are not classified. Subagents never inherit environment variables named for an MCP server (`T3_MCP_URL`, `T3_MCP_BEARER_TOKEN`, `GITHUB_MCP_TOKEN`), so they cannot call those servers from bash. The parent's own `bash` still can: the guard does not recognize a `curl` to an MCP endpoint.

A commit runs without asking only when it targets the session's repository on a branch other than the default branch (the one `origin/HEAD` points to, else a lone local `main` or `master`). It still asks after a `cd`, a branch switch, or `git -C`/`--git-dir`/`--work-tree` earlier in the same command, and a chained `git push` keeps its own prompt. If git cannot answer, it asks. Without a UI (print mode), "ask" means block.

## Yes for this session

Some questions offer a third answer, "Yes, and don't ask again this session" (`s` on the TUI card, a third option in RPC clients such as T3 Code, "Approve for this session" on the web page). It covers only opening a PR (`gh pr create`), writing to a PR or issue (`gh pr comment`, `gh issue create`, the MCP comment tools), and a plain `git push` of the current feature branch to the push URLs it was granted for. The grant lives in memory: a new session or `/tree` navigation ends it. High-risk actions, and Medium ones too wide for one yes (`gh api` writes, merges, dependency changes, MCP pushes, a push from the default branch or to another branch), always ask.

A push grant asks again when the code the push runs changes: the `pre-push` and `reference-transaction` hook files, hooks in the config (`hook.*`), and git settings that run a program or change how git reaches the remote. It is not offered for pushes that recurse into submodules, go to a remote on this machine, or use a `<helper>::` URL or a scheme other than https, http, git, and ssh (git runs a `git-remote-<scheme>` helper for it).

What a push grant does not cover: **what the hooks call.** The hook files are fingerprinted, not the scripts they run. A `pre-push` hook that runs `npm test` or a husky script runs whatever that script is now.

A push over ssh gets no grant, and asks every time, when the ssh config may run a local program for the remote's host: a `ProxyCommand`, `LocalCommand`, `KnownHostsCommand`, `ProxyJump`, `PKCS11Provider`, `SecurityKeyProvider`, or `XAuthLocation` in a block for that host (or under a `Match`), any `Match exec`, `Match final` or `Match canonical`, or `CanonicalizeHostname`. The guard reads `~/.ssh/config` (for `$HOME` and the account's home), the system config (`/etc/ssh`, and Homebrew's under `/opt/homebrew/etc/ssh` and `/usr/local/etc/ssh`), and the files they `Include`, without running ssh; what it cannot read for sure counts. The same goes for an ssh command of git's own (`core.sshCommand`, `GIT_SSH`, `GIT_SSH_COMMAND`), which may read another config, an askpass ssh would run (`SSH_ASKPASS` with `DISPLAY` or `SSH_ASKPASS_REQUIRE`), `SSH_SK_PROVIDER`, and a push URL whose host is not a plain name or address.

A `# why:` may sit on its own line or after the push (`git push -u origin feat/x # why: share it`). The guard reads a command twice, with its comments as words and without them, and grants only when both readings agree. A trailing comment that holds `;`, `&`, `|`, `(`, or `)` may make the first reading see another command, and then that push asks every time; put such a why on its own line.

## Files and paths

- `read`, `grep`, `find`, and `ls` check their `path` against the sensitive-path rules (secret files ask or block).
- `write`/`edit` outside the project ask, except the repo docs folder, the system temp dir (`/tmp`, `/private/tmp`, `$TMPDIR`), and your secure-yolo folders. `/brigadev:yolo-dir list|add <folder>|remove <folder>` manages them (`secureYoloDirs`). Refused as secure-yolo folders: the root, your home folder or a folder holding it, and folders that are, hold, or sit in `~/.pi/agent`, `~/.brigadev`, the brigadev install root, or a credential folder (`~/.ssh`, `~/.aws`, `~/.docker`, `~/.gnupg`, `~/.kube`, `~/.config/gh|git|fish`). A temp root that is your home folder or holds it is not trusted.
- Protected paths (`.git/config`, `.git/hooks/`, shell startup files, `~/.pi/`, git and gh config) ask in every mode, even inside a trusted folder.
- Subagents are blocked outside the project and, for writers, outside their allowed edit surfaces.

## Edit surfaces

`write` and `edit` are blocked outside a writer's `allowedEditSurfaces`. For `bash`, the guard blocks calls that write a literal project path outside the surfaces (`>`, `>>`, `&>`, `tee`, `sed -i`, `cp`/`mv`/`install`/`ln` destinations, `touch`, `mkdir`, `truncate`). That is best effort: variables, globs, substitutions, and scripts run by an interpreter are not parsed. In a git repository the guard also compares the working tree before and after each writer `bash` call and flags files changed outside the surfaces after the fact; it reports them and never reverts anything. Ignored files and repositories without git are not covered.
