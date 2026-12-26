# The spawn prompt follows the ticket's review mode (DRY-99)

Switchyard says, on every ticket, what an agent may finish alone: `review_mode` —
`evidence`, `decision`, `full`, or `null` for *not classified*. Drydock ignored it.
`toTicket()` dropped the field, so the shell never saw it, and every spawn got the
one prompt DRY-94 made host config — which runs a ticket to completion. A
`decision` ticket was launched with instructions that contradicted it.

The prompt is now chosen by the ticket's mode, and the ticket panel does the
choosing.

| `review_mode` | the prompt tells the agent to |
|---|---|
| `evidence` | the DRY-94 default, with the loop widened (see [below](#the-loop-watches-ci-and-the-hand-back-is-conditional)): implement, PR, watch CI and the reviewer, fix red checks and nits, bounded, hand back green-and-answered (728 chars) |
| `decision` | plan first and put the decisions it needs to a human, then stop; once the plan is approved, implement and run through as for `evidence`. A parent's approved plan counts for a work-breakdown child ([DRY-128](dry-128-parent-plan.md)) (1088 chars) |
| `full` | as `decision`, and do not merge — ask for sign-off on the merge, then stop (1088 chars) |
| `null` | Switchyard's rule for an unset mode — *ask, never assume; unset is not evidence*: say so, and ask which mode applies before changing anything (365 chars) |
| absent | the host's ordinary prompt, unchanged. A tracker with no such concept is not an unclassified ticket |

## Where each part lives

| | |
|---|---|
| `daemon/src/tracker/types.ts` | `ReviewMode`, and `Ticket.reviewMode` with its three states |
| `daemon/src/tracker/switchyard.ts` | `toReviewMode` — the one place the wire is read |
| `daemon/src/agent-prompt.ts` | the four defaults, the shared parts, `resolveAgentPrompts` (precedence) |
| `daemon/src/config.ts` | `desk.agentPrompts`, and the boot check over every effective template |
| `daemon/src/server.ts` | `/api/config` serves `agentPrompts` beside the unchanged `agentPrompt` |
| `shell/src/lib/agent-prompt.ts` | `pickAgentPrompt` — where absent and `null` are told apart in the browser |
| `shell/src/components/TicketDetail.vue` | fills the composer from it; re-fills when the fresh mode arrives |

## Absent is not `null`, and that is the whole ticket

`Ticket.reviewMode` has **three** states and collapsing any two is the bug.

- `undefined` — the provider has no such concept (Jira, the fixture) or is a
  Switchyard older than the field. Nothing was said; the ordinary prompt applies.
- `null` — the tracker has the concept and this ticket is not classified. The
  mode's own doc is unambiguous that this must not be treated as permission.
- a mode.

`JSON.stringify` keeps them apart (`undefined` drops the key, `null` stays), which
is what carries the distinction to the browser without a new field. Treating
absent as `null` makes every Jira spawn interrogate you; treating `null` as absent
runs an unclassified ticket unattended, which is the exact failure Switchyard's
docs name.

**A mode this build has never heard of reads as `null`, not absent.** Switchyard
could grow a fourth, and the safe reading of a mode we cannot interpret is the one
Switchyard gives an unset one. Falling through to absent would spawn it under the
run-it-unattended prompt, silently, on the day the server upgraded before Drydock
did.

## Precedence, and why it is asymmetric

1. `DRYDOCK_AGENT_PROMPT_<MODE>` — an explicit word about that mode.
2. `DRYDOCK_AGENT_PROMPT`, for `evidence` **only** — it has always meant "the
   run-it-through prompt", and it stays the prompt for a tracker with no modes, so
   a host that set it and never sees a mode behaves exactly as before.
3. The built-in default for the mode.

`DRYDOCK_AGENT_PROMPT` does **not** stand in for `decision`, `full` or
`unclassified`. Those exist to make an agent stop for a human; a run-it-through
prompt applied to them would put back the failure this fixes, silently, for
exactly the hosts that customised the knob. The cost, said out loud: such an
operator's `decision` tickets get the built-in text, not theirs. `.env.example`
says so beside the knob.

## Every prompt STOPS; none of them waits

`decision` and `full` end by saying *stop and hand back*, never *wait for
approval*. A run that idles on a human under `manual`/`acceptEdits` is failed by
its own gate timeout (DRY-96), and a session that never hands its turn back is one
DRY-60's sweep never clears. Ending the TURN is what fires `markIdle` → handoff →
tracker comment (DRY-94 §3), so asking a human for a decision *is* ending the turn
with the question. The answer arrives as a new spawn — or, supervised, as the
person typing into the pane they are already looking at.

That is also why the plan clause starts with `get_plan`: a Switchyard plan is
approved only by a person (an agent can neither approve its own nor lower the
ticket's mode), so "is it approved yet" is the one fact the prompt has to send the
agent to *read*. A respawn after approval then implements instead of opening a
second draft. The tool names (`get_plan`, `open_plan_draft`, `submit_plan`) are
Switchyard's, and only a Switchyard ticket can reach that text.

Nothing in Drydock transitions a ticket on spawn (there is no caller of
`transition()` anywhere in `daemon/src`), so Switchyard's `plan_required` 422 on a
`decision` ticket cannot fire from here.

## `null` is a behaviour change for every existing DRY ticket

DRY's `default_review_mode` is `null`, so **every ticket in this project is
unclassified** and now asks which mode applies instead of running. That is the
doctrine-faithful reading, and it is deliberate, but it is the first thing a
person firing off a spawn will notice. Three ways back to fire-and-forget:
classify the tickets, set the project's `default_review_mode` (a human action —
lowering it is a 403 for agent tokens), or set `DRYDOCK_AGENT_PROMPT_UNCLASSIFIED`.

## The loop watches CI, and the hand-back is conditional

As first written the loop said "address the CI reviewer's comments until it
reports nothing blocking", and agents kept ending their turn saying they were done
while the PR sat red — failing tests, "important" findings, nits — for a person to
find on their return. Three separate gaps, all in that one sentence: a failing
**check** is not a review comment; an **important** finding is not always
"blocking"; and a **nit** is neither. The shared loop now names all three (CI via
`gh pr checks`, blocking-or-important comments, nits — *fix, or reply on the PR
with why not*), and the closing sentence is conditional: hand back only when every
check is green and every comment is answered, **or the bound is hit**, and then say
exactly what is still red, pending or unanswered. `full`'s sign-off request waits
on the same condition.

What did **not** change is the bound: at most 3 review rounds, and stop waiting 20
minutes after a push, whatever is still pending (it used to say "if none has
landed", which read as the reviewer only). It is the one thing that ends a loop on
a PR that never turns green, and widening what the loop watches without it would
restore the unbounded run DRY-94 exists to prevent. If three rounds turns out to be
too few for a red-CI-then-review-then-nits sequence, that is the knob to turn —
each round is a push plus a full watch — not the conditional hand-back.

Watching CI also means more `gh` calls per round, so the exposure DRY-94 and DRY-96
describe grows with it: the wait is safe under `auto` / `bypassPermissions` /
`dontAsk` (or with `Bash` on "Always allow"), and under `manual` / `acceptEdits`
every `gh pr checks` raises a gate that an unattended run will not answer. The fix
is still the posture, not a bigger number.

Corrected by DRY-129 (`dry-129-hands-off-modes.md`): `auto` can block a call or
now and then ask, and `dontAsk` refuses `gh pr checks` unless an allow rule covers
it.

The cost is length: `evidence` is 728 characters (was 485) and `decision`/`full`
970 (1088 since DRY-128), in a composer a person reads before pressing return. That is the ceiling;
`agent-prompt.ts` says to cut something before adding more.

Like every claim in this file, the loop's *text* is verified and its *effect* is
not: the harness proves these words reach the CLI, not that an agent behaves
differently for them. Whether it stops handing back red PRs is measured by using
it.

## The mode comes from the fresh fetch when there is one

The sidebar's row is up to a poll stale (the daemon caches the list, DRY-72), and a
ticket lifted into `decision` in that gap must not be spawned as `evidence`. The
panel reads the mode off its own detail fetch — which is uncached — and falls back
to the row until that lands. The composer is re-filled **only while it still holds
exactly what the panel put there** (`filledPrompt`, the same guard DRY-94 built for
the host template arriving late), so nobody's edit is overwritten by a mode that
arrives half a second after they started typing.

## Skew, both ways

- **New shell, older daemon:** no `agentPrompts` is served, `pickAgentPrompt` falls
  back to the ordinary prompt for every ticket, which is what that daemon has
  always served. The policy is deliberately not invented in the browser — a copy
  there would drift the first time somebody edited the real one.
- **Old shell, new daemon:** still reads `desk.agentPrompt`, which is unchanged.

## Things that cost time

1. **A `const` is not readable before its declaration.** The first draft called a
   function at module top, above the `const` parts it was built from, and would
   have thrown a temporal-dead-zone error on the first import — from a comment
   that claimed the function existed to avoid exactly that. Caught by reading it
   back, before anything ran. The shared parts now sit *above* the prompts.
2. **A refactor of the default was checked, not trusted, to be a refactor.** The
   first commit rebuilt the DRY-94 sentence from shared parts, so "I didn't touch
   the sentence" was a claim about a split. It was compared against `main`'s
   exported string: identical, 485 characters. (The follow-up below then changed
   the sentence on purpose, so that equality no longer holds — and no longer
   should.) Do the same if you split it further.
3. **A rig in a long directory cannot spawn.** `DRYDOCK_SESSIONS_DIR` inside a
   deep scratch path put the session socket at 115 bytes, over the ~100-byte unix
   limit, and the spawn failed with a message that named the fix. Round 1 timed
   out waiting for a pane instead, which reads as the feature's bug. Read the
   daemon's log before the harness's.
4. **The harness must be registered in BOTH `scripts/` tsconfigs.** It reads the
   DOM in a `page.evaluate`, so it belongs in `tsconfig.browser.json` and must be
   in `tsconfig.json`'s `exclude`; forgotten, it fails loudly in the wrong half
   (`Cannot find name 'document'`) rather than passing.
5. **`/api/tracker/ticket/<KEY>` wraps its answer as `{ ticket }`.** A smoke test
   that read the envelope reported the single-ticket route as dropping the field —
   a false alarm about the one route the panel actually reads.
6. **The two prompt variables in the rig have to differ.** Otherwise absent and
   `evidence` are the same sentence and a build that conflated them passes.

## Not done

- Whether the autonomous ("Run") button should be offered at all on a `decision`
  or `full` ticket. The prompt stops in the right places, but a hands-off posture
  on a `full` ticket is a decision of its own.
- The mode as a chip in the sidebar or panel, so a person can see *why* the
  composer says what it says.
- Anything for Jira. It has no such concept; it takes the ordinary prompt.

## Verifying

`scripts/verify/review-mode-prompt.mts`, rig in
[the README](../../scripts/verify/README.md#the-prompt-follows-the-tickets-review-mode-dry-99).
72 checks, every one on what *arrived* at the PTY (CLAUDE.md trap 3) or on what a
daemon started a particular way *serves*. It covers both tracker providers (a
Switchyard-shaped stub, and the fixture). Of the two skew directions, round 4
measures **new shell, older daemon** by relaying that daemon's real config minus
`agentPrompts` into the page; **old shell, new daemon** is `prefill.mts` rounds 5
and 6, which read the unchanged `desk.agentPrompt` and still pass unmodified
(33 checks).

Discrimination, one mutation at a time (recipes in the README):

| mutation | fails |
|---|---|
| shell ignores the mode (pre-DRY-99) | **16 of 68** — everything but the absent-key ticket, which correctly still passes |
| panel trusts the sidebar row over its own fetch | 2 of 68 |
| a late mode overwrites an edit in progress | 3 of 68 |
| absent reads as `null` *and* unknown reads as absent | 14 of 68 |
| `DRYDOCK_AGENT_PROMPT` speaks for every mode | 1 of 68 |
| boot check validates only the first template | 4 of 68 |
| a daemon serving no per-mode prompts leaves the panel with nothing | 1 of 68 |
| the review loop as DRY-94 first wrote it (no CI, no nits, hand back unconditionally) | 12 of 68 — exactly the `loopChecks` tripwires, the only checks that read the loop's words |
