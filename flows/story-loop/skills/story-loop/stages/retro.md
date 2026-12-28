# 10 · retro

Every time this run was corrected, the factory was wrong somewhere. The retro
asks, for each correction, what would have caught it without a reviewer — and
prefers a check a machine runs to a sentence an agent has to remember.

A correction is every finding that ended `fixed` (whoever found it: the second
reviewer, Copilot, a board note, a human reviewer) and every round sent back
(`back:1`, `back:2`, … in the order of `LOOP json history`). Every
finding from a human reviewer (`"source":"human-review"`) counts as one too,
whatever its verdict: a rejected or parked comment still says what a colleague
had to ask about. Name it in a lesson; `check: none` with a note is the honest
answer when there is nothing to learn.

**An angle on the smaller model is a lesson.** When this run's second review
ran an angle on `angle-sonnet` (its findings were rarely fixed here), write
one lesson for it, `check: review`: rewrite its prompt so it stops raising
what gets rejected (name the two most common rejection reasons), or propose
dropping it. The human decides; the loop only stopped paying Opus for it.
A rewrite has a floor: it keeps in scope every kind of finding the angle had
fixed (name them from the ledger). A rewrite that only makes it quieter raises
its fix rate and loses what it caught; the ledger shows that later as fewer
fixes a run, and then the rewrite is undone, not tightened again.

**Friction counts too.** A run can go wrong without being corrected: a worker
that fought a stale instruction, guessed a port, or retried a failing command
until it passed. The run keeps a small count of that whether or not
diagnostics are on (failed tool calls, guard denials, refused `LOOP`
commands), and every worker and the verifier end their report with a friction
line, which you copy onto the task when you accept it (`LOOP task <id>
'{"friction":"…"}'`; the verifier writes its own into `results.json`). Read it all:

```bash
LOOP friction          # counts by stage and program, the failures that repeated, what workers and the verifier reported
LOOP put friction '[{"id":"x1","what":"the brief named port 3000; the app ran on 3002, found by trying"}]'
```

Record each thing worth learning from as one item; `'[]'` when nothing slowed
the run. The retro does not pass without the list, and each item is named in a
lesson's `from` exactly like a correction.

When there is at least one correction or friction item, start
`story-loop:advisor-fable` with job `retro`, the corrections (each with what
was wrong and how it was fixed), what `LOOP friction` printed and the pattern
slugs `LOOP ledger` already knows; build the lessons from its answer. Group
them into lessons and record them:

```bash
LOOP put lessons '[{"id":"l1","pattern":"missing-empty-state","from":["r2","back:1"],"check":"test","proposal":"request spec for a list with no rows, in the spec template for index pages"}]'
```

- `pattern`: a short lowercase slug for the kind of mistake, not this
  instance. The slugs are a closed vocabulary: the ledger counts patterns
  across runs, and a new spelling hides a recurrence. `LOOP put lessons`
  refuses a slug the ledger does not know and prints the known ones, nearest
  first; reuse one, or mark the lesson `"new": true` when no run here has had
  this kind of mistake.
- `check`: where the lesson belongs, the most reliable that fits —
  `lint` (a rule, with an error message that names the root-cause fix),
  `type`, `test` (a test or a test template), `api` (make the wrong thing
  impossible to write: a helper, a banned call, a directory boundary; a file
  name such as `*.server.ts` or `*.hot.ts` carries a boundary both a lint rule
  and an agent can read without opening the file),
  `tooling` (a script, a seed task or a `.devloops` recipe entry in the
  product repo: what a worker had to work out by hand), `review` (a judgement call no machine can make: a rule the standards
  reviewer reads, as a review aspect or a `.devloops` angle with its prompt),
  `feature-map` (the verifier had to discover it), `factory` (story-loop
  itself was wrong: a stage file, a worker prompt, a script), `prose` (a line in
  AGENTS.md or this skill — the last resort: it is not enforceable), or `none`.
- `proposal`: what the check would be, concretely enough to build. `none`
  takes a `note` saying why nothing can catch it. Read the repo's own checks
  first (its lint and test scripts, pre-commit hooks, CI workflow): when one
  that would have caught it exists but is not wired up or is silently broken,
  that is the proposal, not a new check. A friction item with nothing to
  learn is `none` with a note saying why: that is the honest answer, not a gap.
- Nothing was corrected and nothing slowed the run → `LOOP put lessons '[]'`.

Do not build the checks in this story's branch: they are their own change.
Update `.start-story/feature-map.md` now for every `feature-map` lesson, and
update `.start-story/test-map.md` for test-harness facts workers had to
rediscover (RVM/env wrappers, spec auth/flag helpers, Capybara setup, fixture
gotchas — both files are local, not part of the PR). In both, delete every
entry this run showed to be wrong or whose file no longer exists: a stale note
misleads every later run. `LOOP pass retro "<n lessons>"` — refused without
the friction list, or while a correction or a friction item has no lesson —
writes the run's line to the ledger, friction counts included. Then run
`LOOP ledger` and tell the human, shortest first: any pattern that now shows
in two or more runs, and the tiers that keep being returned.

A pattern in two or more runs is a check worth building now, as a GitHub issue
of its own that a later run can take (`/story-loop gh-<n>`); so is a `lint`, `type`,
`test`, `api` or `tooling` lesson at its first run, since a machine check is cheap to build. For each one, run
`GH promote <pattern> --dry-run`: `exists: <url>` means it is already filed
(open, or closed without being done), so give the link; `handled` means its
issue was closed as completed, and the pattern is now marked handled; otherwise
it prints the issue's title and body. Show that draft to the human and file it only on their yes, with
`GH promote <pattern>`. It works after the run has ended; it reads the ledger,
not the run. A `factory` lesson is never filed in this repository: `GH promote`
prints its draft and says it belongs to story-loop; hand that draft to the
human for whoever maintains story-loop.

Passing the retro ends the run: `active.json` is archived into
`.start-story/<story>/run-<time>.json`, and the hooks stop guarding the
checkout. The retro comes once, after the review: every reviewer's comment is
learned from. Tell the human the run is done. Run `LOOP end` for
a run dropped before its retro; it writes the ledger line too, so that run
still counts.

## The ledger after the run

A review angle whose findings are fixed less
than one time in five over three or more runs is noise: at the retro, propose
tightening its prompt in `.devloops` (or dropping it), with its numbers and
the floor above. Dropping one that still earns a fix a run needs the human to
say where those defects get caught instead.

When the check for a lesson lands, mark its pattern handled:

```bash
LOOP handled <pattern> "<where it landed: PR, commit or issue>"
```

`GH promote` does this on its own when the pattern's issue was closed as
completed. A handled pattern shows `✓ check landed <date>` under it in the
ledger; a run started after that date which still hit it adds
`⚠ came back after its check landed: <stories>`. The check did not hold: tell
the human at the retro, and fix that check rather than file a new one.
