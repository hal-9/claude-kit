# 3 · quality

What a machine can say about the diff is settled before any reviewer, model or
human, spends attention on it. Everything is committed; run:

```bash
QUALITY --lint '<lint command for the changed files>' [--lint '<another>']
QUALITY --no-lint "<why this repo has no linter for these files>"
```

Give it the repo's own linters on the files this change touched
(`bundle exec rubocop app/x.rb`, `npx eslint a.js`); structural measures such
as complexity come from them. It records, for this exact code tree:

- **lint**: every command must exit 0. Fix the offense, never the rule: a new
  `rubocop:disable` is itself a signal below.
- **signals in the added lines** (what was there before is not this change's):
  `lint-disable` (a linter or type checker switched off in place),
  `skipped-test` (skipped, pending or focused), `workaround-comment` (a comment
  that explains a shortcut instead of removing it: "for now", "hack", TODO),
  `bare-comment` (one per file: new comments that link no URL; delete them, or
  accept naming the repo rule or outside cause that needs them), `new-doc` (a
  new markdown file; accept it naming the contract line that asks for it),
  `size` (the diff's code, test files not counted, is over the lane's
  budget), and `lane` (a story outside the `heavy` lane changes what the lane
  table calls hard to undo: a migration or schema file, or a path that plainly
  names auth, billing or payments); and from what the diff takes out of the tests: `deleted-test`,
  `fewer-tests` and `fewer-assertions` (a test file that lost more tests or
  assertions than it gained). A folded redundant test is accepted naming the test
  that still protects the behaviour; a weakened test is restored.

Each signal has an id (`file:line:kind`, or `size`, or `lane`). Remove it (a worker fixes
the root cause; then `LOOP back quality build "<what>"` if code changes, commit,
run again), or, only when it is right as it stands:
`LOOP quality accept <id> "<why>"` (several at once:
`LOOP batch '[["quality","accept","<id>","<why>"],…]'`). `size` is accepted with what made it grow
(`"over by 120 lines: drag-and-drop order and the preview, added at sign-off"`);
`lane` with why the files it names are not hard to undo here (`"the auth
folder's copy strings only"`), or the story is re-signed into `heavy` with
the human (`LOOP put lane '<lane>' "human: …"`), which clears it when the gate
runs again. Neither ever stops the run. Both head the report's *needs your decision* list, where
the human accepts it or asks for a split. Accepted signals are named in the
report. `LOOP pass quality "<lint clean · n signals accepted>"`: refused
while lint fails, a signal is undecided, or the results cover older code or
another base. The stage is never skipped: with nothing flagged it passes as it is.

Every recorded run replaces the one before, also after the stage passed: a
run whose lint fails takes the gate back to failing, and while a run is still
going the gate waits for it. Publication, readiness, the report and the board
read that decision, not the stage's old `passed`. To look without changing
anything, `QUALITY --explore --lint '<command>'`. The base is the run's: a
`--base` that differs is refused.
