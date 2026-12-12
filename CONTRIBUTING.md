# Contributing to brigadev

brigadev is a personal project. Issues are welcome; pull requests from outside are not accepted
(the repository only lets collaborators open them). If you have a fix in mind, describe it in an
issue, with the code if it helps, and it can land from there.

## Filing an issue

- **A bug?** Use the bug report form. Include the smallest steps that show it, what the agent or
  the guard did and what you expected, the brigadev version (`/brigadev:status`, or the commit
  from `git rev-parse --short HEAD`), your Pi version (`pi --version`), Node version and
  platform. The output of `/brigadev:doctor` often says more than a description.
- **A guard decision you think is wrong?** Paste the exact command or tool call and the mode
  (`/brigadev:mode status`). A command that should have asked and did not is a bug; if it lets a
  subagent or an unattended run past a gate, treat it as a security problem (below).
- **A workflow, agent, command or setting you need?** Use the feature request form, and say what
  you were doing in Pi and where brigadev got in the way.
- **A bug in Pi itself?** If it reproduces with plain `pi`, without brigadev loaded, report it to
  Pi instead.
- **A security problem?** Never in a public issue: see [SECURITY.md](SECURITY.md).

## Building it locally

You need [Pi](https://pi.dev), Node.js 22.19 or later, and git with a `user.name` and
`user.email` set (the tests make commits in scratch repositories). There is no build step: Node
runs the TypeScript directly.

```sh
pi -e .                     # try your checkout in one Pi session
npm test                    # the harness's and the T3 add-on's tests; needs no install
```

The typecheck installs pinned TypeScript and Pi types without saving them as dependencies:

```sh
npm run typecheck:install
(cd runner && npm ci)
npm run typecheck
```

CI ([`.github/workflows/test.yml`](.github/workflows/test.yml)) runs `npm test` on Node 22 and 24,
the typecheck, and the runner's tests (`cd runner && npm test`). Agent evals
(`npm run eval`) call a real model, so they are not part of CI; see
[docs/subagents.md](docs/subagents.md#evals).

## Conventions

Pure logic lives in `lib/` and is covered by `tests/`; extensions in `extensions/` are thin
adapters over the Pi API. The orchestrator's rules are in
[`assets/orchestrator.md`](assets/orchestrator.md) and the files next to it.

## License

brigadev is [MIT](LICENSE) licensed.
