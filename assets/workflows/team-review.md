---
name: "Review a team PR"
description: "Review a teammate's PR read-only and draft the review comments"
order: 30
questions:
  - id: pr
    label: "PR number or URL (empty: pick from a list)"
    kind: text
  - id: focus
    label: "Which lens matters most?"
    kind: choice
    options: ["All fitting lenses", "Risk", "Reliability", "Readability", "Resilience", "Rendering (UI)"]
    default: "All fitting lenses"
  - id: notes
    label: "Anything to pay attention to?"
    kind: long
---
Team PR review request, started from the workflow menu. Use the `brigadev-review` skill: review one frozen change with the 4R lenses that fit its risk, and save the ledger as `reviews/pr-<number>.md` in the repo docs folder (not under a branch name, which could collide with your own review of that branch).

- Pull request: {{pr}}
- Focus: {{focus}}
- Pay attention to: {{notes}}

When no pull request is given, run `gh pr list --search "review-requested:@me" --state open --json number,title,url,updatedAt` and show the list. With no PR, say so and ask for a PR number in your reply, then stop. With 1 to 5 PRs, call `ask_user_choice` with one option per PR (`#number title`) and free text for another PR; with only 1 PR, add the option "Another PR". With more than 5, offer the 5 most recently updated plus free text.

Review read-only: never run `gh pr checkout` and never switch or touch the user's working tree, and never change the author's branch or the code. Read the PR with `gh pr view`. Freeze the candidate with `gh pr diff <number> > "$SCRATCH/candidate.patch"`; this replaces the review skill's `git diff` freeze step. When the reviewers need the files, fetch the PR head into a detached worktree under the project's `.worktrees/` (`git fetch origin pull/<number>/head`, then `git worktree add --detach .worktrees/review-pr-<number> FETCH_HEAD`; first add `.worktrees/` to `.git/info/exclude` when it is not ignored yet, so the user's tree shows no new files) and remove it after the review.

"All fitting lenses" means let the risk of the change pick the lenses. Any other focus: name the chosen lens first, then add the lens that covers any high-risk category the change carries (data, security, contract, concurrency, delivery, untested) and say so.

Then draft the review comments with the `brigadev-comment-writer` skill, each tied to a `path:line`, and show them. Post nothing unless the user asks; posting goes through the guard.
