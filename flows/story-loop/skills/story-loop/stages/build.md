# 2 · build

Adapted from savvy-flow (johnnyvizz/claude-kit, MIT). Same roles: you think, plan, decide and review; workers
execute. Never do a worker's job yourself, and never let a worker do yours.

The task is fixed: implement the draft PR on this branch. Plan = *How
(Proposed)*, definition of done = every Test Step. In a round that came back
from a later stage, the task is only the defects named in the `back` reason.

## 1. Plan

1. Read what the plan names: the files, CLAUDE.md / AGENTS.md, recent history
   of those files. Use a `story-loop:worker-haiku` only for wide searches.
2. If the story touches visible UI, design decisions are yours, from the
   story's design links: write them into the brief as concrete specs
   (structure, states, which existing components to reuse). Workers never
   invent UI. No design link for a UI story is a gap start-story should have
   grilled; build it from the existing components with the advisor's call, and
   record a `parked` finding naming the decision for the human review. A check with a Figma frame
   (`design` in the check list): read it with the Figma MCP
   (`get_design_context`, `get_screenshot`) and put its sizes, spacing,
   colours and copy into the brief; verify fails the check on any deviation.
   A check with a prototype (`design.kind: prototype`, an HTML or Artifact
   mock-up) counts the same: open it (`read_artifact` for a claude.ai
   artifact) and put its visible text word for word, its states and its
   controls into the brief. Verify holds the page to the prototype, so a
   wording the brief left out comes back as a round.
   Any task that touches HTML, CSS or client-side JS: run the
   `modern-web-guidance` skill once, before writing the briefs, and put the
   patterns it returns into them as concrete specs (the native element or API
   to use, the deprecated one to avoid). The hook refuses a worker brief that
   names front-end files until the skill has run in this story; only on the
   human's word that it cannot be used: `LOOP put web_guidance "human: <why>"`.
3. Break the work into tasks, each with:
   - a self-contained brief: what, where, constraints, definition of done, how
     to verify, the Test Step(s) it serves;
   - the **test seam** where behaviour changes (request spec, component,
     model, Jest module), so the worker builds test-first there; mechanical
     tasks name none;
   - **the test map** (when `.start-story/test-map.md` exists): pass its path
     in every build and blind-acceptance brief so workers do not spend dozens
     of turns rediscovering how this repo runs specs (RVM/env wrappers, auth,
     profile switching, feature flags, fixtures and Capybara setup);
   - **the pattern to copy**: the existing file that does this the way this
     codebase wants it done, and, where the neighbourhood has an old or
     deprecated way, the one not to copy. A worker repeats whatever it reads
     next to its change; choosing the example is your job, not its luck;
   - dependencies on other tasks;
   - a tier.
4. Publish the tasks (`LOOP put tasks …`) and go on; the human already signed
   the plan. Ask only if a reading of the plan would lead to materially
   different work.

### Blind acceptance tests first (`standard` and `heavy` lanes)

The worker that builds a behaviour also writes its test, and a test written next
to the code checks what the code does, not what was asked: agents pass a test by
bending it more often than by fixing the code. So before the first build task,
one task writes the acceptance tests from the outside:

- a fresh `story-loop:worker-sonnet` (`worker-opus` for a heavy story) gets only
  the Test Steps verbatim, the seam each one is tested at (a request spec, a
  component test), the existing test file to copy the style of, `.start-story/test-map.md`
  (when present), and how test data is made. No *How (Proposed)*, no task list,
  no file names of the implementation;
- one test per Test Step, through the public interface, failing now for the
  right reason (the run shown in its report);
- you review them against the Test Steps only, commit them on their own, and
  record them: `LOOP put acceptance '{"commit":"<sha>","files":["spec/…"]}'`.

The build tasks then make them pass and add the finer tests at lower layers. A
later change to an acceptance file is a quality signal (`acceptance-changed`):
accepted only when the test was wrong about the Test Step, saying how. A story
with no testable Test Step (copy only) skips this; say so in the task list.

## 2. Tier

Pick the cheapest tier that gets the task right the first time.

| Agent | Model | Use for |
| --- | --- | --- |
| `story-loop:worker-haiku` | Haiku | mechanical edits, renames, config, boilerplate, running suites and reporting |
| `story-loop:worker-sonnet` | Sonnet | standard feature work, known-cause fixes, a few files, clear requirements |
| `story-loop:worker-opus` | Opus, high effort | delicate or unfamiliar work: multi-file changes, invariants, many edge cases, messy code |
| `story-loop:worker-opus-max` | Opus, max effort | the hardest tasks: unclear root cause, subtle logic, a bug that survived a first attempt |

You, the conductor, run on Opus and keep the overview, the design and every
judgment; Fable is only the read-only advisor (`story-loop:advisor-fable`),
never a worker. A hook refuses any delegation that is not one of these four,
the advisor, or an agent that names `opus`, `sonnet` or `haiku`.

Unsure between two → the higher one; a task returned once goes up a tier.
Insight and thoroughness both needed → two tasks: `worker-opus-max`
investigates and writes a precise brief, `worker-opus` implements it.

**A bug story, or a defect sent back whose cause is not obvious** (or one that
survived a first fix): the brief prescribes the diagnosis, in this order, and
the report shows each step.

1. **A command that fails on this bug** before any theory: a test, a curl, a
   script, run at least once with its output shown. It reproduces the exact
   symptom reported, the same way every run, in seconds. No such command →
   the worker says what it tried and stops; it does not guess.
2. **Shrink it** until every remaining input or step is needed to fail.
3. **Three to five ranked hypotheses**, each saying what result would prove it
   wrong; probe one variable at a time. Temporary logs carry one tag
   (`[DEBUG-<4 hex>]`) and a grep for it removes them before the report.
4. **The regression test goes where the bug really happens** (the call path
   that triggered it), written before the fix. When no such place exists in
   the code, the report says so: that is a lesson for the retro.
5. The report names the hypothesis that held; it goes into the commit message.

If the Agent tool lists the workers without the `story-loop:` prefix, use
those names. If it lists none, `LOOP block build "story-loop workers not loaded; start a new session"`.

## 3. Delegate

- One Agent call per task, `subagent_type` = the tier agent, `description` =
  the task title verbatim (the board matches workers to tasks by it).
  Independent tasks in parallel in one message; dependent ones in order.
- The worker cannot see this conversation. The brief carries file paths,
  design specs, the constraints that matter, and the exact verification.
- **Red first.** Every behaviour change starts with a test that fails for the
  right reason; the worker shows the failing run, then the passing one.
  One slice at a time: one test, the least code that passes it, then the next
  test. Not all tests first: tests written ahead of the code check the shape
  the worker imagined, not the behaviour it built.
- **Through the public interface.** Tests call the code the way its callers
  do and check what they get back, not the database behind it or a private
  method. Mock only at the system's edges (external APIs, mail, time,
  randomness); never the project's own classes or modules.
- **Tests to the point.** The brief sizes tests by what the change decides
  (each branch, boundary or default), not by its methods or inputs. Put both
  questions into it: *for each decision, would a test fail if it broke?* (no
  → a test is missing) and *for each new test, what plausible change makes it
  fail, and does another test already catch that?* (no answer, or already
  caught → do not write it). Prove each behaviour once, at the lowest layer
  that can: the service or model spec owns the rule, the request or controller
  spec only its mapping to HTTP (status, message), the component test only
  what the user sees. Inputs that differ only in data → one parametrized test.
  A test whose only assertion is that something the change removed is gone
  verified the change but protects nothing afterwards: write it only when the
  absence is the requirement (a permission withdrawn, data that must stay
  hidden); otherwise the worker removes it before the commit and names it in
  the report.
  Never trimmed: authorization, input validation, personal data, money, data
  integrity, and regression tests for a real bug (a review finding included).
  When the repo has a `writing-tests` skill, the brief names it. The worker's
  report names the behaviour each new test protects.
- Do not implement in parallel with workers. While they run, prepare the next
  briefs or the review checklist, then end your turn. Each worker's report
  arrives as a notification that wakes you; the stop gate lets you end the
  turn while workers it saw start, or the loop's own helpers, are still
  running. Never wait by polling files, sleeping or watching the checkout go
  quiet.
- **Parallel workers share this checkout, so they never share files.** Give
  each parallel task its own files; tasks that touch the same file, the same
  test database or the same fixtures run one after another. Workers do not
  commit — you commit accepted work, one task at a time, so nobody's
  half-done change ends up in another task's commit. Tests that need one test
  database (Rails request specs, migrations) run serially.

## 4. Review every result

Treat a worker report as a claim to check.

1. Read the actual diff, not the report.
2. Against the brief: scope creep, missing parts, silent assumptions, design
   deviations, anything that departs from the PR description.
3. What a careful reviewer would catch: edge cases, error paths, broken
   invariants, regressions next door, missing verification, and tests that
   repeat a behaviour another test (or another layer) already proves.
   And what the quality gate will flag next: a linter switched off in place,
   a skipped test, a comment that justifies a shortcut. Return those now; a
   workaround is fixed at its cause, not explained. A comment without a URL
   and a markdown file nobody asked for go too.
   A report that names a **better fix** than the one it shipped is a decision,
   not a note: when it fits the signed contract, return the task for it;
   when it does not, record a `parked` finding with what it would cost. A small
   diff is never the reason to keep a shortcut.
4. Re-run the verification yourself when it is cheap or the report is vague.
5. **Accept**, or **return** to the same or a higher tier with a precise list
   of defects. A report whose friction line is not "none" has its line copied
   onto the task (`LOOP task t3 '{"friction":"…"}'`): the retro reads it. Count each return on the task (`"returns": 1`
   in the same patch, kept when it is accepted later): the ledger judges the
   tier table by it. Take over only for a one-line correction. Two return rounds per
   task, then once to `worker-opus-max` with the failing command; still
   failing → `LOOP block build "<task and what keeps failing>"`.

## 5. Close the stage

Every task accepted (`LOOP task <id> '{"status":"accepted","files":[…],"steps":[…]}'`,
or one `LOOP batch` call for several) → commit (atomic,
signed, lint clean). Before passing build, check every Test Step and every
exclusion/fallback row in the signed contract against the committed diff and
tests — catching a missing contract row here avoids an extra full cycle when the
map runs at the report stage. Then run the affected spec and Jest suites once, on the
committed code; failures go back to the tier that owns the code. When the
contract recorded a verification plan, run each required check through the
trusted runner on the committed code (`LOOP verification run <id>`), side by
side where section 6 allows it: a worker's "suite passed" is not a record. An
affected suite whose command is
exactly a required check's, on the same commit with nothing uncommitted, is
run once, through the runner: its passing record is that suite's run too. Run
only the affected suites no check covers yourself. A worker's earlier red and
green runs never stand in for either; lint and the mutation baselines run as
before. (This saves the duplicate run by instruction; the runner records only
what it ran.) Then `LOOP pass build "<n tasks, suites run>" --start quality` — refused while a
task is not accepted, anything is uncommitted, or a required check has no
passing record for this code.

## 6. The task list and the required checks

Publish the task list for the board with
`LOOP put tasks '[{"id":"t1","title":"…","tier":"sonnet","status":"pending"}]'` and
change one task at a time by its id as it moves (`running`, `accepted`,
`returned`): `LOOP task t1 '{"status":"running"}'`, several in one call with
`LOOP batch '[["task","t1","{\"status\":\"running\"}"],["task","t2","{\"status\":\"running\"}"]]'`.
A patch changes only `status`, `title`, `tier`, `files`, `steps`,
`friction` and `returns`; the id and the build round stay, and every other
task is left as it is. On accepting a task, add the files its diff changed
and the Test Steps it serves (`LOOP task t1 '{"status":"accepted","files":["app/…"],"steps":[1,3]}'`),
read from the diff you reviewed. The map
says what a task meant to touch; it is not proof of what a change can break,
so it scopes the brief and the report, never which browser checks are skipped.
In a round back from a later stage, `put tasks` the earlier tasks again with
the new ones, so the map stays whole. Each task is stamped with the build round it was
recorded in.
Change a task or finding without restating the list: `LOOP task <id> '{…}'`
changes one task, `LOOP finding <id> <verdict> "<note>" [--commit <sha>]`
changes one finding, and `LOOP put tasks` and `LOOP put findings` refuse a
list that leaves out a recorded id (unless `--replace`).

Pass when every task is accepted, the affected suites are green and the work
is committed: the script refuses while a task is not `accepted` or the
checkout has uncommitted changes.

**The checks the contract requires run through the trusted runner.** When the
contract names the suites that must pass before publication, record them at
sign-off with stable ids:
`LOOP verification set '[{"id":"models","command":"bin/rspec spec/models","version":1}]'`
(only what the story needs; a repo with no such list keeps the old behaviour).
Run each with `LOOP verification run <id>`: the script runs the command itself
on the committed code and records the tree, exit status and a sanitized log.
Build then passes only with a passing record of every required check for the
code as it is, and publication asks again: a later commit means running them
again. A worker saying the suite passed is not a record. Changing the plan
makes a new revision; records of the old one do not count for it.

**Checks that share nothing run side by side.** When two or more required
checks share no database, no port and no file they write, and leave no file
git sees (untracked and not ignored), even for a moment, start them all from
one background Bash call, so one notice comes when the last has ended:
```bash
set --; for c in <id> <id>; do LOOP verification run $c & set -- "$@" $!; done
s=0; for i; do wait $i || s=1; done; exit $s
```
It waits for each process id, as a bare `wait` returns 0 and hides a failure.
Keep the loop: the hook refuses the same commands written out one after another
in one call. If a permission prompt or the classifier denies this call, rule 10
holds: the allow rules `doctor.mjs` prints may not cover it, and one call per
check is another way to the same effect, so only the human may choose it. The
exit status says only that one failed: read each check's own line in the
output. A check with no line of its own was refused and has no record. After
starting it, `LOOP wait build background "<the checks>"`, and `LOOP start build`
only once the call has ended. Shared, or not known → one after another; Rails
specs on one database stay serial. Edit and commit nothing while they run. A
check that fails while another ran (also with `code moved while it ran`, or
refused with `commit first`) is run again alone, once, before any work goes
back; a second failure goes back to the tier that owns the code. Pass build
only after every one has ended, reruns included.
