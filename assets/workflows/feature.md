---
name: "Feature"
description: "Build something new; the agent picks the size, or you choose a quick change or plan first"
order: 10
questions:
  - id: what
    label: "What should be built?"
    kind: long
    required: true
  - id: area
    label: "Area or files involved"
    kind: text
  - id: criteria
    label: "Acceptance criteria"
    kind: long
  - id: ticket
    label: "Ticket or link"
    kind: text
  - id: size
    label: "How big is it?"
    kind: choice
    options: ["Let the agent decide", "Quick change", "Plan first"]
    default: "Let the agent decide"
---
Feature request, started from the workflow menu. Explore first, then analyze, then implement.

- What to build: {{what}}
- Area or files: {{area}}
- Acceptance criteria: {{criteria}}
- Ticket or link: {{ticket}}
- Size: {{size}}

Every size except a "Quick change" starts with an `Analysis:` block before the first source write: a probe that fails on the current code (the command and its output, proving the feature is absent), numbered specs with their checks, the docs scope, and backward compatibility (what existing callers, flags, or formats notice); with "Plan first", the grill's feature document stands in for the `Analysis:` block: its explore step runs the probe and logs it, and its Spec phase writes the specs, the docs scope, and backward compatibility.

"Quick change" means work inline, test first, in one work unit and its commit, with no feature document; if it needs more than that, stop and say so instead of growing it. "Plan first" means track it per `odd-tracking.md` with this request quoted verbatim as L1, run the quick grill following `grill.md` in the assets root named in the orchestrator prompt (settle what the code, docs, and request answer; ask only the forks you cannot settle; write the specs and the tasks without accept asks), then run the plan review loop and stop for the user's approval before the first source write, unless the review note says the plan was approved automatically, in which case build it (`odd-tracking.md`, "Ready and approval": the user approves it with `/brigadev:ready <doc>` for the unattended runner; "go" builds it here). "Let the agent decide" means apply the usual tracking rule: only multi-session work gets a feature document.
