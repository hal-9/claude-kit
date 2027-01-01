# 8 · report

First the PR leaves draft and every reviewer is asked at once, so Copilot and
the people review the change while CI runs:

```bash
GH ready                  # the PR leaves draft at the published commit, recorded
GH copilot-request        # Copilot reviews the published commit; asked again after each fix until it has nothing to add (at most copilotRequests times)
```

`GH ready` checks the run before it calls GitHub at all: the publication must be
the push stage's (never the contract's draft push), HEAD the published commit,
and every gate must hold for it; otherwise it refuses and nothing changes. It
leaves a PR a human already marked ready as it is; you never set a PR back to
draft and never merge. Ask the people the repository names for this kind of
change (CODEOWNERS, or whom the human named at the contract) with
`gh pr edit <pr> -R <owner>/<repo> --add-reviewer <login>` when none were asked
yet. Do not wait for any of them here: their comments are the review stage's.

Then the required CI of the published head:

```bash
GH ci --wait              # in the background: polls until pass | fail | none, at most --minutes 20
```

Start `GH ci --wait` in the background right after `GH copilot-request`. On the
first report of a run (when `.start-story/<story>/map.json` does not exist yet
and Copilot was requested), also start `GH copilot-wait --minutes 3` in the
background before spawning the Fable map advisor and walkthrough worker: if
Copilot returns comments within 3 minutes that warrant a fix round, you avoid
spending Fable tokens on a throwaway map and walkthrough (wait only up to 3
minutes; if Copilot is clean or still running, proceed immediately with the
walkthrough and map while CI finishes). On later rounds (where `map.json` and
`walkthrough.json` already exist and only get a cheap delta update), start both
immediately while CI runs; neither needs the CI result, and both belong in the
run before `LOOP report-draft` and `GH report` (so any `breaks` finding from the
map is settled first and an exported `review.html` includes them). `GH ci`
without `--wait` records the state once.

It compares with the checks the base branch requires (branch protection and
rulesets), so a required check GitHub has not started yet counts as pending,
also when no check exists at all yet. A requirement keeps its producer: where
the policy names the GitHub App that must report a check, only that app's
check run on the PR's head commit counts, and a check of the same name from
another app or a commit status never stands in for it. Where the policy says
any source (or names none), every producer of that name must be green. The
latest result per producer decides (a rerun replaces the failed run); GitHub's
`skipped` and `neutral` satisfy a requirement as they do on GitHub, and a state
the script does not know is `unknown`, never green. Merge-queue and
merge-commit runs are not read: the decision is about the PR's head commit. Its last line says what the required set
is and where it came from. Still pending at the deadline → it ends
with an error that says so; start it again. Failing → read the failure; a code fix goes
`LOOP back report build "<what>"`.

`unknown` means the policy could not be read: GitHub answers 404 or 403 both
when nothing is required and when your token may not see the rule, so neither
is taken as "nothing required". The exception: GitHub's message that the
repository's plan has no rulesets is an answer (no ruleset requires a check),
not an unreadable policy. On `unknown`, green visible checks prove nothing:
`LOOP wait report human "which checks are required on <base>?"`, and record
their answer with `LOOP put required_checks '["rspec","lint"]'` (`'[]'` when
they say none). That list is approved for this repository and this base
branch: it is used together with whatever the policy does show, its names
match any producer (as GitHub's "any source"), and it is dropped when the base
changes — ask again then. Report passes only on
`pass`, or `none` when GitHub or the human said nothing is required.

`GH ci` also checks the PR is still the one this run opened — same branch,
same base, head equal to the published commit — before and after it reads the
checks. If someone else pushed, it records `head_moved` and stops: tell the
human; their commit was reviewed by nobody here. If the human changed the base,
it says so: `LOOP put base <new base>` and run it again. If a human closed,
merged or marked the PR ready meanwhile, `GH` says so and records it; that is
their decision — never reopen it or set it back to draft, and tell them what
this run still had open.

The report is what the human reviewer reads instead of re-deriving the change:
their time is the scarce part, so it costs them less to read than it cost you
to write. Lead with what they should look at, in this order: what needs their
decision (a size over the lane's budget, a lane signal, parked findings, findings left open
at the round cap, accepted quality signals except `bare-comment`, a skipped Copilot review, hard
decisions as built), the flow chart from `.start-story/<story>/flow.md` in a `mermaid`
block (GitHub renders it) with what changed in it marked, then the evidence.
Accepted `bare-comment` signals are listed under the quality gate.
Say how large the diff is against the lane's budget (lines of code, and the
lines in tests beside them), which files to read first, and for the tests
this story added: the behaviour each one protects, and what was deliberately
left untested.

**The facts are rendered, not retyped.** After `GH ci` and the cleanup entries
below, `LOOP report-draft` writes `.start-story/<story>/report.md` from the
run's state: the head, the lane and how the plan was approved, what needs a
decision, the flow chart, per check its verdict (n of the approved m), the
quality gate, the mutation outcomes, findings by verdict with every rejected
and parked one named, required CI and where the required set came from, the
rounds, the later half of *Cleanup*, and the line that the ticks are an
agent's run. Do not run `LOOP json` for it and do not retype a number. Open
the file and fill what is marked `story-loop:fill`: what the change does,
which files to read first, what changed in the flow chart, the tests this
story added (the behaviour each protects, what was left untested on purpose)
and what the change removed. Add what only you know: a second reviewer weaker
than another vendor, a rerun and why. `GH report` refuses a file with a slot
left. Running the draft again replaces an unfinished one; a finished report
is kept unless you pass `--force`.

**What is left for later is recorded, not only written.** Three kinds of
"later" leave nothing behind but a sentence: the feature flag the change ships
behind (someone has to remove it), an accepted `workaround-comment` signal,
and a finding rejected as a pre-existing defect (`"introduced": false`, see
`stages/triage.md`). Give each one entry before the report:

```bash
LOOP put cleanup '[{"id":"k1","what":"remove the reading_list_v2 flag and its off arm","from":"flag:reading_list_v2","when":"two weeks at 100% with no rollback","cost":"two code paths in the list view and a check per arm"}]'
```

`from` names where it came from: `flag:<name>`, the signal id or the finding
id. `when` is the condition under which it can be done; `cost` is what leaving
it costs. An entry that needs no issue says why with `"no_issue"` instead of
`cost` (the flag is removed by this team's release checklist). `LOOP pass
report` refuses while one of the three has no entry. The report's *Cleanup*
section says, in a few lines, what this change removed and what is to be
removed later, each with its condition.

Filing is not a gate. `GH cleanup --dry-run` prints one issue draft per entry
(what, where to see it, what it costs, the condition) and says which are
filed already; show the drafts to the human with the report, and file only on
their yes: `GH cleanup <id>...` (all entries with no id). It files each once,
however often it runs, and works after the run has ended
(`GH cleanup --story <story>`, read from the ledger). Do not wait for the answer.

Post the report:

```bash
GH report --body-file .start-story/<story>/report.md
```

It creates or edits the one report comment (found again by a marker), so a
retry never posts twice. It refuses when the PR head is no longer the
published commit. If it fails, the report stays `attempted` and the stage does
not pass; run it again to reconcile. Screenshots go where the human chose at
sign-off (`LOOP json evidence_sharing`): `pr` → add
`--attach .start-story/<story>/evidence/<file>` (current `gh` uploads them to
GitHub, visible to whoever can see the PR; check `gh pr comment --help` lists
`--attach`); `artifact` → export the board as one self-contained page
(`node ${CLAUDE_SKILL_DIR}/board/server.mjs --root "$PWD" --export .start-story/<story>/review.html`:
the run, the map and walkthrough with the code at the published commit, every
screenshot and clip), publish it as a private page with the Artifact tool, and link
it in the report; `none`, or nothing recorded → they stay on the board
and the report says the reviewer cannot see them. A reviewer who is not at
this machine sees no board: without `pr` or `artifact` the evidence is yours
alone.

Tick the passing Test Steps in the description and change nothing else in
it; read the description first and stop if the human changed it since
sign-off (with `deliver-story` installed, `goals.mjs apply` does both).

## The walkthrough: the change, explained so it can be followed without reading all the code

The human owns code they may no longer read line by line. The walkthrough
lets them follow it anyway: changes grouped by the Test Step they serve, a
note beside each block of lines, and every note saying what it rests on. The
board opens it full screen from its *The change* card; it shows the code
from git and the mutant outcomes per line, so the walkthrough holds only
words and line numbers, never code.

Start `story-loop:worker-sonnet` with: the path `LOOP diff` prints (or when
`.start-story/<story>/walkthrough.json` already exists for an earlier commit on
this branch, give it that file plus the delta patch from `LOOP diff --since
<prev_commit>` so it updates only the affected chapters, notes and line numbers), the
commands that print the fields it needs, one each: `LOOP json tasks` (the files
and Test Steps each serves), `LOOP json findings`, `LOOP json evidence.mutants`,
`LOOP json evidence.quality`, `LOOP json lane.hard` (it runs them; do not print
them here, and do not hand it the whole state file), the path of the verify
results and the build reports (the hypothesis that held, for a bug). Tell the
worker to self-check its output with
`LOOP walkthrough --check .start-story/<story>/walkthrough.json [--map .start-story/<story>/map.json]`
(read-only, allowed for workers) before returning so schema and line-anchor
errors are fixed in one pass. It writes
`.start-story/<story>/walkthrough.json`:

```json
{
  "summary": [
    {"label": "What users saw", "text": "…"},
    {"label": "Cause", "text": "…", "basis": "proven", "evidence": "spec/x_spec.rb:14 fails on the old code"},
    {"label": "Fix", "text": "…"},
    {"label": "Guard left behind", "text": "…", "basis": "proven", "evidence": "…"},
    {"label": "Side effect to expect", "text": "…", "basis": "claim"}
  ],
  "hypotheses": {"facts": ["blank, no error", "< 1,000 works"], "rows": [
    {"text": "New release", "fits": [true, false]},
    {"text": "URL over 10 KB + helper never settles", "fits": [true, true], "held": true}]},
  "chapters": [{"step": 1, "title": "…", "lead": "…", "changes": [
    {"file": "app/x.rb", "what": "one sentence: what this change does",
     "notes": [{"lines": [11, 13], "text": "…", "basis": "proven|claim|risk", "evidence": "…"}],
     "fold": "one line, only when the change is trivial (a rename, a route verb)"}]}],
  "tests": [{"file": "spec/x_spec.rb", "proves": "the behaviour it protects"}],
  "gaps": [{"where": "x.rb:24", "text": "what no test covers, and whether on purpose"}]
}
```

- **Summary first**, for a feature: goal, how, proven by, hard decisions as
  built, guard left behind, side effect to expect. For a bug: what users
  saw, cause, why it showed that way, fix, guard, side effect.
- **`hypotheses` only for a bug**: the facts as columns, every explanation
  weighed as a row, the one that held marked. It shows the human why this
  fix and not another.
- **Notes sit on new-file line numbers** near the changed lines. Explain
  every block that is not obvious, and a single line on its own when it
  carries the logic. Write for someone who knows the product, not this
  code: what it does and why, not what the syntax says.
- **`basis` is the point.** `proven` only with `evidence` naming the test,
  browser check or killed mutant that shows it; `claim` is your reading;
  `risk` marks what the human should look at (a hard decision, a surviving
  mutant, a parked finding, a line no test covers). Never `proven` from
  reading the code.
- `gaps` names every surviving or accepted mutant and every uncovered
  branch, with the reason.

**The map comes first.** In the `standard` and `heavy` lanes the walkthrough
opens with the map of how the change was built; the human reads that before
any code, and opens a component to see its lines. Read `stages/map.md`, start
`story-loop:advisor-fable` with job `map`, and save its answer as
`.start-story/<story>/map.json`. The answer is usually on disk already, exactly
as sent: `.start-story/<story>/answers/<agent id>.json`, named by the id the
Agent tool returned for this map. Copy that file over `map.json`; write the map
out yourself only when it is missing or still holds that agent's earlier answer
(not auto mode, another harness, an older Claude Code, or other text around
the JSON). The map uses the ids of the one
that was signed, and says why wherever the build differs from it. A practice it
marks `breaks` that nobody chose is a finding: record it (`"source":"map"`) and
settle it like any other before the report.

Then `LOOP walkthrough .start-story/<story>/walkthrough.json --map .start-story/<story>/map.json`.
It refuses a walkthrough that misses a changed file, puts a note far from any
changed line, or says `proven` without evidence, and a map that leaves a
changed file out, names a pattern or practice outside the catalog or differs
from the signed plan without a reason; fix what it names and run it again.
After the retro, `LOOP ledger` lists what the catalog lacked (`gaps`); tell the
human about one that shows in two or more runs, with the entry you would add
to `.devloops/patterns.json`.
It records the walkthrough for HEAD; after any new commit, update it from the
delta (`LOOP diff --since <prev_commit>`) and record it again.

`LOOP pass report` — refused unless the reviews' evidence covers HEAD, no
finding is open, the PR is marked ready for HEAD and Copilot was asked, HEAD is
published, required CI passed on it, the report for it is confirmed on
the PR with its comment id, and a walkthrough is recorded for HEAD. Then
tell the human, in this order: what needs their
decision (parked findings), what was verified, and that the PR is ready for
review — another developer approves, a human merges. Point them at *Walk
through this change* on the board: the map first, the code behind each
component, and whatever the map marks as not in the signed plan. Then go
straight on to the review (`stages/review.md`).
