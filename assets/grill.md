# brigadev — Grill (lazy-loaded)

Parent session only. Plan a feature by interviewing the user: settle its decisions one question at a time, then have them accept the specs and the tasks. The feature document (`odd-tracking.md`) is the grill's only state: everything asked and answered is written there as it happens.

Each phase ends with its Log line (`- Lk (<date>): <text>`), whose text is `Grill done (<n> questions)`, `Specs accepted (qN)`, or `Tasks accepted (qN)`; the quick grill's are `Quick grill done (<n> questions)`, `Specs written`, and `Tasks written`. `/brigadev:grill` runs the full grill (phases 1–3); "Plan first" runs the quick grill (below).

## Start or resume

- New: create the feature document per `odd-tracking.md`, unless a workflow already did, with the topic or the workflow request verbatim as L1, then explore (phase 1, step 1); the document exists before the first question and holds the probe's log.
- Resume: when the topic is the name or path of an existing feature document in the repo docs `tasks/`, or the user asks to resume one, continue that document and keep its L1. Continue at the first phase whose end line is missing from its Log, reading either set of end lines (all three present: go to "Then"). Number new questions after the highest `qN` in its Log. An existing `## Specs` or `## Tasks` changes only by targeted edits per `odd-tracking.md`'s update rule, keeping task status.

## 1. Grill

1. Explore first: read the code and docs the topic touches, and run a probe that fails on the current code (for a bug, its reproduction); log the command and its output. Never ask what the code or docs answer.
2. Ask one question per `ask_user_choice` call, never a batch: 2–6 options, each option's `description` its consequence or tradeoff, the recommended option marked by passing its 1-based number as `recommended`, free text allowed. Ask first what other questions depend on. Number questions `q1`, `q2`, … across the whole grill.
3. After each answer, before the next question, write it down:
   - a new fork: append `- Dn: <decision> (qN)` to `## Decisions`;
   - an answer that refines an existing decision: rewrite that `Dn` and add `qN` to its citation list, `(q1, q2, q3)`;
   - always append the Log line `- Lk (<date>): qN "<question>" → "<picked label, or the free text verbatim>"`.
   The citation goes at the end of the line: the ready gate reads `- Dn [..]:` as an unreadable decision.
4. Free text that defers the question becomes `- Dn (open): <question> (qN)`. Free text that asks something back is answered in your reply, and the question is asked again with the same `qN`.
5. A dismissed question is not logged: it is asked again with the same `qN` on the next turn or on resume. With "No interactive UI", ask it in your reply as a numbered list and stop; the user's next reply is that `qN`'s answer, logged verbatim.
6. Words the grill settles go to `## Terms`, after `## Decisions`, as `- <term>: <definition>; avoid: <words>` (the avoid part only when there are some).
7. The phase ends when no open fork would change a spec. A recorded `(open)` decision does not hold it open: it goes forward into the specs as open and blocks only at the ready gate. Say how many questions you asked, and log `Grill done (<n> questions)`.

## 2. Spec

Write `## Specs`: numbered `S#`, the user's words verbatim where they gave them, each citing the `D#` it rests on (`- S2 [D1, D3]: …`) and with a `Check:`. Also propose the docs scope and backward compatibility as specs. Every spec is a proposal until the user accepts the batch. Show them in your reply, then ask one `ask_user_choice` with two options, "Accept the specs" (recommended) and "Change a spec", free text allowed. Each ask is a question with its own `qN`, logged like a Grill answer: Free text is a change; "Change a spec" asks which and how in your reply; a dismissal or no UI as in Grill step 5. Apply a change per `odd-tracking.md`'s update rule: rewrite only the affected `S#` and reopen only its linked tasks; then ask again. On acceptance, log `Specs accepted (qN)` with that question's number.

## 3. Tickets

The same for `## Tasks` per `odd-tracking.md`: thin end-to-end slices, each tested at the highest seam that proves it, with `deps:` and a backticked `done:` command (a bug: its reproduce task first, `done: ! <cmd>`). Ask with two options, "Accept the tasks" (recommended) and "Change a task", handled as in Spec; on acceptance, log `Tasks accepted (qN)`.

## Quick grill

For "Plan first": phases 1–3 as above, with every rule kept (Grill step 1's explore and its logged probe, for a bug its reproduction; writing each answer before the next question; `(open)` decisions, dismissals, and no UI; the Spec and Tickets content, a bug's reproduce task first) but two changes:

- Settle every fork the code, docs, and request answer yourself, writing each as `- Dn: <decision> (settled: <reason>)`, and ask with `ask_user_choice`, as in Grill, only the forks you cannot settle: real product or design choices; zero questions is fine. Log `Quick grill done (<n> questions)`.
- Write `## Specs` and `## Tasks` without the accept asks, logging `Specs written` and `Tasks written`; then "Then".

## Then

Continue with `odd-tracking.md` "Ready and approval": the plan review loop, then stop and tell the user the plan is ready for `/brigadev:ready <doc>` (approval for the unattended runner), or "go" builds it here; when the review note says the plan was approved automatically (the user turned auto-approve on), build it now instead. Nothing is written in the project before approval.
