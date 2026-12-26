# A parent's approved plan counts for the tickets its breakdown opened (DRY-128)

Approving a plan with a work breakdown opens child tickets, and Switchyard starts
a `decision` child on the parent's approval (`assertStartableReviewMode`). The
built-in `decision` and `full` prompts only looked at the ticket's own plan, so an
agent spawned on a child wrote a second plan and handed back with no code.

`PLAN_FIRST` now carries one more sentence:

> If it has none, an approved parent plan whose work_breakdown lists this ticket
> counts: build only this ticket's part.

## The two conditions are Switchyard's

Both come from `rowParentPlanStatus` and the guard around it:

- **The breakdown opened this ticket.** A ticket filed by hand under an approved
  parent was never part of what was approved. The agent can check this itself:
  the parent's `get_plan` lists each row's `created_ticket`, under
  `current_revision.work_breakdown`.
- **The ticket has no plan of its own.** One it does have is the plan somebody is
  working on.

The prompt is narrower than the guard in two places. In both the agent plans and
stops, which is the safe side.

- Switchyard also lets a run start on a child whose own plan is unapproved while
  the parent's is approved. The ticket asks for the parent's plan only when the
  child has none.
- `rowParentPlanStatus` matches a breakdown row from **any** revision of the
  parent's plan, while `get_plan` shows only the current revision's rows. A child
  opened by an earlier revision and not listed again (`existing_ticket`) by the
  approved one can be started, and the agent does not see it listed.

## What did not change

`full` still says not to merge. A ticket with no approved plan either way still
gets "write one, then stop". A host that set `DRYDOCK_AGENT_PROMPT_DECISION` or
`_FULL` keeps its own text; `.env.example` gives the sentence to copy.

## The length

`decision` and `full` went from 970 to 1088 characters, past the figure DRY-99
called the ceiling. Nothing else in either prompt could go without weakening a
limit, and the review loop's words are shared with `evidence`. The next addition
should cut something first.

## Verifying

`scripts/verify/parent-plan-prompt.mts` runs the real CLI against a stand-in
Switchyard and judges the call log and the files; `review-mode-prompt.mts` checks
the served text. Rigs and counts are in
[the README](../../scripts/verify/README.md#a-parents-approved-plan-counts-for-its-breakdowns-tickets-dry-128).
The real-CLI run is headless, with a stand-in for the DRY-53 brief and no Bash:
it shows what the agent does with the sentence, not a whole run through review.
