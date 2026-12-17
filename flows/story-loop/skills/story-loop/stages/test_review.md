# 5 · test_review

Everything is committed (the quality gate passed on a clean checkout). For every changed
source file with behaviour, run the mutants against the tests that cover it:

```bash
node ${CLAUDE_SKILL_DIR}/scripts/mutate.mjs --test '<command running the covering tests>' [--adapter node|jest|vitest|rspec|bun|exit] [--link <untracked path>] <file>...
# Two or more files with different covering tests: share one worktree pool and deduplicate baselines
node ${CLAUDE_SKILL_DIR}/scripts/mutate.mjs --plan .start-story/<story>/mutate-plan.json --jobs 4
```

**The runner's report decides, not its exit code.** A test command that exits
nonzero has not necessarily caught the mutant: a database that went away, a
hook that failed, a file that no longer loads all exit nonzero too. Make the
command write the runner's JSON report to `$STORY_LOOP_REPORT` (the script sets
it per run) and the adapter reads what failed:

| Runner | Command | `--adapter` |
| --- | --- | --- |
| node:test | `node --test --test-reporter=$STORY_LOOP_NODE_REPORTER --test-reporter-destination=$STORY_LOOP_REPORT <files>` | `node` (recognised) |
| Jest | `npx jest --json --outputFile=$STORY_LOOP_REPORT <files>` | `jest` (recognised) |
| Vitest | `npx vitest run --reporter=json --outputFile=$STORY_LOOP_REPORT <files>` | `vitest` (recognised) |
| RSpec | `bundle exec rspec --format json --out $STORY_LOOP_REPORT <files>` | `rspec` (recognised) |
| Bun | `bun test --reporter=junit --reporter-outfile=$STORY_LOOP_REPORT <files>` | `bun` (recognised) |
| anything else | the plain command | `exit`, said explicitly |

A command the script does not recognise is refused until you name the
adapter: nothing is read by exit code silently. With `--adapter exit` every
failing mutant is rerun against the unmutated code in the same slot, and counts
only if that clean run passes — slower, and still weaker than a report. A
structured adapter whose command writes no report is refused at the baseline.

It works in a throwaway git worktree of HEAD, so the checkout is never touched,
even when it is killed. That copy gets the untracked paths `.devloops` lists
under `worktree.entries` (linked or copied) and `node_modules`; `--link` adds
one more for this call, but a path the tests always need belongs in
`.devloops`. If the unmutated baseline fails there, it says so, names the tests
that failed (a test that timed out first: it fails on clean code under load and
turns its mutants inconclusive) and the listed paths the checkout lacks. The diff is taken against the run's base; a `--base` that gives
another merge base is refused (change the base with `LOOP put base`, which
decides every diff-scoped gate again). The result is recorded as this
attempt's evidence for the code tree and merge base it ran on, with the
command, adapter and runtime that produced it. Each call claims its files: a
newer call for a file replaces that file's earlier outcomes, other files keep
theirs, in whatever order the calls finish, and while a call for a file is
still running, or after it failed, test review is not satisfied. Every mutant
has an id (`file:line:hash`). `--explore` runs and prints without recording
anything: use it to look, never to decide.

**Run them side by side where the tests share nothing.** Mutants run one at a
time by default, each running the covering tests again, which is most of this
stage's time. `--jobs <n>` (at most 8) runs up to n at once, each slot in its
own copy, and every slot first proves the unmutated tests pass there. A call
opens no more slots than it has mutants to run, and all mutate calls in all
checkouts of the repository share one budget of slots
(`STORY_LOOP_MUTATION_CAPACITY`, default 4): a call waits for its first slot
and takes more only while some are free, so starting several calls at once
never runs more test processes than the budget. A runner that starts its own
workers takes more of the budget per slot: `--weight <n>` (or make it run
single-worker: `jest --runInBand`, `node --test --test-concurrency=1`).
`--budget <seconds>` stops starting mutants after that long; the rest are
recorded as not run and need a decision like any other. Pick `--jobs` by what
the tests share outside the checkout:

- tests that touch no database, port or shared file (Jest, Vitest, `bun test`,
  plain unit tests): `--jobs 4`;
- tests on one shared database (Rails request, model and service specs, unless
  the repo's `config/database.yml` names the test database after
  `TEST_ENV_NUMBER`, which the script sets per slot): `--jobs 1`. Specs on a
  shared database fail by accident when run together, and an accidental failure
  would count as a kill.

If a slot's baseline fails, the call stops before any mutant counts; run it
again with `--jobs 1`, never with fewer tests.

**Use `--plan` when mutating 2+ files with different covering specs.** Write a
JSON array `[{"test":"<covering spec command>","files":["app/a.rb"]}, …]` to
`.start-story/<story>/mutate-plan.json` and run `mutate.mjs --plan <file>
--jobs <n>` once. Every entry keeps its own covering tests and lane cap, while
all entries reuse **one** pool of disposable worktrees (skipping repeated
`git worktree add/remove` and redundant per-slot baselines when entries share a
command, and running baselines only in as many slots as an entry has mutants).
For single-file calls, pass `--test` directly as above. Run calls side by side
only where the tests share nothing; calls whose tests use one shared
database run one after the other, each with `--jobs 1`, because two calls'
slots on one database fail each other by accident. For Rails, `--jobs 4` needs a test database per
slot: the repo's `config/database.yml` names the test database with
`<%= ENV['TEST_ENV_NUMBER'] %>`, and each slot's database exists
(`TEST_ENV_NUMBER=2 bin/rails db:create db:schema:load RAILS_ENV=test`, for 2
to 4). `/story-loop setup` warns when it is missing.

`mutate.mjs` runs the first mutant run fail-fast (`--fail-fast` / `--bail`) on
structured adapters (never on baselines), so killed mutants exit on the first
failing test while survivors still run the full suite, and batches Ruby syntax
checks into one interpreter call. Unmutatable file waivers recorded with
`LOOP mutant accept <file> "<reason>"` carry forward automatically to later
attempts when the file's `HEAD` blob is byte-for-byte unchanged.

The board's test-review card shows a running call live: mutant n of m, killed
and survived so far, what each slot runs now and the tail of the last run.

The scope is every changed file the script can mutate (Ruby, JS, TS; not test
files), taken from the diff against `--base`, not from the files you name. The
stage passes only when all of it is accounted for:

- **killed** → the report attributes the failure to the mutant: an assertion
  failed, or a test body threw (a runtime error) and the unmutated code passed
  when run again right after; and a second run of the mutant fails the same test
  (same name and, where the runner reports it, the same file) the same way
  (once only, or another failure kind, is a flaky test: `inconclusive`). That second run first asks
  the runner for the failed test alone, which is quick; when that does not show
  the same failure, or cannot tell which file its test is in, the whole command
  runs again; a timeout, a signal or a missing report confirms nothing. The kind is kept (`assertion`, `runtime`,
  `setup`, `exit-code`) and shown in the walkthrough. A failed hook counts only
  the same way: setup can fail because of the code under test.
- **SURVIVED** → a missing test: have a worker write it and run the mutants
  again. Only when the mutant changes nothing observable:
  `LOOP mutant accept <id> "<why it is equivalent>"`. It stays a survivor in
  the report, with your reason.
- **UNVERIFIED** → the tests failed, but nothing could check the mutant still
  parses (ts, tsx and jsx are checked with the project's own `typescript`
  package; without it there is no checker). It is not a kill. Install
  `typescript` in the project, or look at the mutant and accept it with what
  you saw.
- **timeout / not run (over `--max`)** → decide each: raise `--max` or
  `--timeout` and run again, or `LOOP mutant accept <id> "<reason>"`.
  Not-run mutants are printed as a count per file with the reason
  (`not run: <file> <n> (over --max 10)`); every row, with its id, is in the
  log the output names (`every row: <path>`, also for `--explore`).
  `LOOP mutant accept <file> "<reason>"` covers the not-run mutants of one file.
  Several accepts go in one call: `LOOP batch '[["mutant","accept","<id>","<why>"],…]'`.
- **invalid / build** → did not parse or compile; not counted, nothing to do.
- **collection** → the mutant made a test file fail to load (the clean code
  loads): no behaviour was tested, so it is not counted as a kill.
- **infra** → the failure was not the mutant's: the unmutated code failed the
  same way when run again (a dependency outage, a port in use). **inconclusive**
  → the report was missing or contradicted the exit code, or the run died of a
  signal. **no tests** → the command selected no tests. Fix the cause and run
  again; the stage does not pass while one is left. A recheck narrows doubt;
  it does not prove a flake absent.
- **A changed source file you did not pass** → run the mutants on it, or
  `LOOP mutant accept <file> "<why it needs none>"`.
- Changed files of a type the script cannot mutate (templates, styles) are
  listed as `outside`; give them the same treatment by hand — break one thing
  per behaviour, see which test fails — and name them in the report.
- A file that is a symlink out of the disposable copy is skipped, never
  written through.

**The lane sets how much mutation the story gets** (`graph.json`, `lanes.*.mutants`),
read from the run, so you pass no `--max` unless you mean to change it. The
cap is spent on mutants that parse (one that does not is replaced by the next),
and spread over the changed lines (every line gets one mutant before any line
gets a second, and each round is spread over every file and hunk of the call,
its beginning, middle and end first), so a capped call is sampled across the
whole change, the same way on every run:

| Lane | Mutants per call | Files |
| --- | --- | --- |
| `light` | 10 | front-end only (JS, TS); Ruby files are listed as not mutated in this lane and do not block |
| `standard` | 25 | all |
| `heavy` | 60 | all |

Results under one lane do not count after the story is re-signed into
another, and none of them merge into the new lane's results: run the mutants
again for every file. Name the lane's left-out files in the report.
Name the adapter in the report too, and say so when it was `exit`.

**Kills on other code are history — except across strictly disjoint runtimes.**
After a round back to build (or new commits in this stage) every mutant in the
changed runtime runs again: a changed caller, fixture or dependency can turn an
earlier kill into a survivor even when the mutated line and the test file are
unchanged. `mutate.mjs` carries earlier kills across trees **only** when every
file changed since the prior tree belongs strictly to a disjoint runtime (e.g.
a JS/CSS-only edit carrying non-Capybara Ruby RSpec kills, or a Ruby-only edit
carrying Jest/Vitest/Bun/Node JS kills) under the exact same merge base, lane,
command, adapter and runtime. Capybara/system specs and the `exit` adapter are
never carried across trees. Calls on the same tree, base and attempt still
merge (one call per file group, or a retry). Mutation slots lease their
`TEST_ENV_NUMBER` across every checkout of the repository, so two stories'
mutants never share a test database number.

**Tests you add here go through the quality gate now.** A survivor killed with
a new test changes the code after the quality gate passed. Before passing test
review, run `QUALITY` again with the same lint commands: a clean run brings the
passed gate up to date, so the push does not find it stale and send the run
back. Test files do not count against the budget; a size signal is accepted
with its reason as in the quality gate (`stages/quality.md`).

Never delete a test because of a mutation result. A test goes only when it is
wrong or truly redundant on its own merits, and then name the test that still
protects the behaviour.

**Mutants find missing tests; read the new tests for redundant ones.** For
every test this story added, ask what plausible change to the code would make
it fail, and whether another test already fails for it: the same rule proven
again one layer up (a controller spec repeating the service spec's refusal),
inputs that differ only in data written as separate tests, a framework or
type guarantee restated, an expected value rebuilt with the code's own logic,
a test whose only assertion is that something the change removed is gone (it
verified the change once and protects nothing after; keep it only when the
absence is the requirement, a permission or hidden data, otherwise remove it
before the commit and name it in the report).
Have a worker fold a redundant test into the one that already covers it (merge,
do not just delete), then commit and run the mutants again like any test
change. Never trimmed: authorization, input validation, personal data, money,
data integrity, and regression tests for a real bug (a review finding
included).

The stage passes only with at least one valid mutant and no inconclusive
runs; with nothing to mutate (only templates, say), skip it with the reason. The
script refuses that skip while the diff changes a file the mutants run on, unless
the reason is the human's (`human: …`).
Changed tests → commit, run the mutants again (the evidence must cover the
committed tree). A missing test that needs production code to change →
`LOOP back test_review build "<what>"`.
