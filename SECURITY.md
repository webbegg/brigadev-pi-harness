# Security

## Reporting a vulnerability

Please don't open a public issue. Report it privately through
[GitHub's private vulnerability reporting](https://github.com/webbegg/brigadev-pi-harness/security/advisories/new),
with what you found, how to reproduce it (the command or tool call, the permission mode, and
whether it ran in the parent session, a subagent or the runner), and what it lets an attacker or
a misbehaving agent do. You'll get a reply as soon as possible, and credit in the fix if you want
it.

## What matters most

brigadev is pre-1.0 and only the latest `main` gets fixes. The guard recognizes command forms; it
is not a sandbox, and the limits it documents ([README](README.md#known-limits),
[docs/safety.md](docs/safety.md)) are known. These are the boundaries we care about most:

- **The guard.** Every `bash` and `bg_start` command and every `write`/`edit` of the parent and
  its subagents is classified. Pushes, PR creation, merges, publishing, destructive, privileged
  and dependency commands, writes outside the project, secret files and protected paths
  (`.git/config`, `.git/hooks/`, shell startup files, `~/.pi/`) ask in both modes. A documented
  form of one of these that runs without asking is a vulnerability.
- **Subagents.** Children never get a confirmation: what would ask is blocked, writers are held to
  their allowed edit surfaces, and they never inherit environment variables named for an MCP
  server. A child that pushes, opens a PR, writes outside the project or reaches an MCP server's
  credentials is a vulnerability.
- **Approvals only a person gives.** The `Approved:` line of a plan is written by code after your
  confirm (or the auto-approve you turned on), and the guard blocks the agent from writing it.
  The evidence log the PR gate trusts cannot be written through `write`/`edit`, nor by a bash
  command that names it together with a write. Forging either is a vulnerability.
- **Local files with sensitive content.** The evidence log (`~/.brigadev/<repo>/evidence/`) holds
  commands and output tails in plaintext with mode 0600; subagent run folders
  (`~/.brigadev/<repo>/runs/`) are 0700 with 0600 files. Credentials in commands are masked
  before they reach the `brigadev:*` bus, as a best-effort filter.
- **The runner.** The experimental runner runs a worker unattended. Its worker and verifier run
  with GitHub, SSH and API credentials removed from their environment, git hooks and credential
  helpers turned off, and an integrity check of settings, refs and hooks before their work is
  trusted ([runner/README.md](runner/README.md#containment-what-it-stops-and-what-it-cannot)).
  A way for the worker to reach those credentials or to push past the runner is a vulnerability.
- **Evals.** An eval child gets an allowlisted environment, since a case file wrote its task. It
  is not a sandbox: the child can still read files under `HOME`.
