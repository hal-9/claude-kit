# 11 · retro

Every time this run was corrected, the factory was wrong somewhere. The retro
asks, for each correction, what would have caught it without a reviewer — and
prefers a check a machine runs to a sentence an agent has to remember.

A correction is every finding that ended `fixed` (whoever found it: the second
reviewer, Copilot, a board note, a human reviewer in a follow-up) and every round sent back
(`back:1`, `back:2`, … in the order of `LOOP json`, field `history`). When
there is at least one, start `story-loop:advisor-fable` with job `retro`, the
corrections (each with what was wrong and how it was fixed) and the pattern
slugs `LOOP ledger` already knows; build the lessons from its answer. Group
them into lessons and record them:

```bash
LOOP put lessons '[{"id":"l1","pattern":"missing-empty-state","from":["r2","back:1"],"check":"test","proposal":"request spec for a list with no rows, in the spec template for index pages"}]'
```

- `pattern`: a short lowercase slug for the kind of mistake, not this
  instance. Read `LOOP ledger` first and reuse a slug that already exists: the
  ledger counts patterns across runs, and a new spelling hides a recurrence.
- `check`: where the lesson belongs, the most reliable that fits —
  `lint` (a rule, with an error message that names the root-cause fix),
  `type`, `test` (a test or a test template), `api` (make the wrong thing
  impossible to write: a helper, a banned call, a directory boundary),
  `review` (a judgement call no machine can make: a rule the standards
  reviewer reads, as a review aspect or a `.devloops` angle with its prompt),
  `feature-map` (the verifier had to discover it), `prose` (a line in
  AGENTS.md or this skill — the last resort: it is not enforceable), or `none`.
- `proposal`: what the check would be, concretely enough to build. `none`
  takes a `note` saying why nothing can catch it. Read the repo's own checks
  first (its lint and test scripts, pre-commit hooks, CI workflow): when one
  that would have caught it exists but is not wired up or is silently broken,
  that is the proposal, not a new check.
- Nothing was corrected → `LOOP put lessons '[]'`.

Do not build the checks in this story's branch: they are their own change.
Update `.start-story/feature-map.md` now for every `feature-map` lesson (it is
local, not part of the PR). `LOOP pass retro "<n lessons>"` — refused while a
correction has no lesson — writes the run's line to the ledger. Then run
`LOOP ledger` and tell the human, shortest first: any pattern that now shows
in two or more runs, and the tiers that keep being returned.

A pattern in two or more runs is a check worth building now, as a GitHub issue
of its own that a later run can take (`/story-loop gh-<n>`); so is a `lint`, `type`,
`test` or `api` lesson at its first run, since a machine check is cheap to build. For each one, run
`GH promote <pattern> --dry-run`: `exists: <url>` means it is already filed
(open, or closed without being done), so give the link; `handled` means its
issue was closed as completed, and the pattern is now marked handled; otherwise
it prints the issue's title and body. Show that draft to the human and file it only on their yes, with
`GH promote <pattern>`. It works after the run has ended; it reads the ledger,
not the run.

Passing the retro ends the run: `active.json` is archived into
`.start-story/<story>/run-<time>.json`, and the hooks stop guarding the
checkout. The human review is still pending in that record. Tell the human the
run is done, and that once the PR has reviewer comments or is merged they pick
it up in any session here with `/story-loop review <story>`. Run `LOOP end` for
a run dropped before its retro; it writes the ledger line too, so that run
still counts.
