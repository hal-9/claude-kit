# 1 · contract

`LOOP start contract`, then, by source:

- **Shortcut story (`sc-…`):** run the `start-story` skill for it: draft,
  grill, sign-off review.
- **GitHub issue (`gh-…`):** read `stages/contract-github.md` and follow it;
  it is the same four steps without Shortcut.
- **A task in the human's words (`task-…`):** read `stages/contract-task.md`
  and follow it; the same four steps with no ticket behind them.

Either way the result is a draft PR whose description has the same seven
sections; every later stage reads only that.

**Read linked PR discussions, not just their files.** Whenever the story, epic
or an ADR links an open or recently merged PR (a prerequisite, stacked branch or
ADR PR), read its review threads and conversation comments (`gh pr view <n>
--comments` and review comments), not just its title and changed files. Design
changes agreed in PR comments that are missed here turn into a full v2 rebuild
hours later.

**Before the sign-off, ask the advisor.** Once the description is drafted and
before it goes to the human, start `story-loop:advisor-fable` with job
`contract`, the story or issue text, the drafted description and the known
pitfalls: the output of `LOOP ledger --lessons` (what earlier runs here got
corrected for, most frequent first) and of `LOOP ledger --decisions` (the hard
decisions earlier runs were signed off with, newest first: chose, over, why,
and what the plan first proposed where the human changed it at sign-off: do
not propose again what they turned down).
The advisor says where the new plan contradicts an earlier decision; such a
contradiction is itself a hard decision, named on the sign-off page with the
earlier one it goes against. Work its
gaps, hard decisions and lane into the description and the sign-off. This is
the plan everything after it builds on, so it is the one place Fable always
runs.

**Where you disagree with the advisor, answer it once.** Send it your evidence
(file and line, a command's output) for each point you would not take, in the
same agent when your harness can continue one, else a fresh advisor given its
own answer and your evidence. It withdraws, keeps the point with evidence, or
names what neither of you checked. One round only; a point still disputed goes
to the human with both reasons.

**In the `standard` and `heavy` lanes, another vendor checks the premises.**
When Codex is set up (`stages/second_review.md`), start it at the same moment
as the advisor, in the background, read-only, so it adds no wait. Its prompt,
in a file next to `signoff.json`, holds the story text, the drafted
description and this:

> Check every claim this plan makes about the code (what exists, what a
> function returns, what a setting does) against the code, and quote file and
> line for each. Name each premise that is wrong and what it changes: often
> the work gets smaller. Then, without asking anything, write what you would
> build from this text alone: the files you would change, the test names, and
> the expected values they assert. Do not judge the plan; predict it.

```bash
node ~/.claude/plugins/marketplaces/openai-codex/plugins/codex/scripts/codex-companion.mjs \
  task --fresh --prompt-file .start-story/<story>/premises.md
```

A different model's blind spots differ from Fable's and yours, and a
prediction cannot hide a guess the way an opinion can. Compare its
prediction with the plan: where it would build something else, the text is
ambiguous there, and the fix is a sharper line in the description, a term, or
an assumption on the page. A wrong premise is a gap like the advisor's, and
where it shrinks the work, propose the smaller scope. Skip it in the `light`
lane, where building is the cheaper experiment, and when Codex is not set up.

**A PR already exists** (contract is never skipped; adopting is reconciling):
check it belongs to this repo and to this story or issue, is a draft and open,
note its base and head; check the head branch out here and confirm the
checkout is clean. Read its description: when it has the seven sections and a
human approval you can point at (a sign-off comment, or the human saying so in
this session), use it; otherwise run the sign-off below on it. Either way the
page is recorded (`LOOP signoff`) and put to the human (`LOOP wait contract
human`): the script passes contract only on a sign-off version the human was
asked about and approved (see *Asked is not approved* below), whose branch,
base and lane are the run's. Then record the
fields and the check list as below and pass contract — the script checks the
checkout is on the recorded branch.

At the sign-off, settle everything the run needs from the human in one go. It
all goes on the sign-off page (below), not into the chat:

- the sign-off itself (what start-story's review would say goes onto the page;
  do not print it in the chat as well);
- that signing off also allows this run to commit and push to this one story
  branch without asking again;
- that the repository and branch are the ones they mean: show the repository
  (`LOOP json repo`), the story branch and the base branch;
- the browser for the verify stage: Chrome (the Claude in Chrome extension) or
  BrowserOS neo — run the browser preflight from `stages/verify.md` (*Browser preflight*) now, so a missing
  browser is fixed while the human is here and not hours later. Then start the
  server verify will use, on the port it will use, record it
  (`LOOP put environment …`), and open its URL in that browser: when it lands
  on a login page, the human signs in (or saves the credential) for that exact
  host and port now. A login saved for `:3000` does not open `:3002`;
- how each check gets its data: the commands you run before the verifier
  starts (a `bin/rails runner` script, a seed task, a test-data endpoint
  called with `curl`). The verifier changes the page only by clicking and
  typing, never by writing data with JavaScript in the page: a subagent's page
  writes are refused by the permission check, with nobody there to approve
  them;
- where verify will test (see *Where the browser tests* in `stages/verify.md`): a local
  server started from this checkout is the supported path; any deployment
  needs the commit it serves, or the human's word that testing other code is
  acceptable;
- the verification matrix for verify (see `stages/verify.md`), with your proposal — every
  check gets a stable id (`1-uk-mobile`); an empty matrix means "no user
  journey" and needs the human's word. For large matrices (6+ checks), you may
  propose an explicit `"watch": ["<path glob>", …]` list per check (approved by
  the human at sign-off) so a narrow fix only reruns checks whose watched paths
  changed. When a check plays media end-to-end, pick the shortest eligible
  fixture/asset (e.g. ≤ 30 s) that satisfies the Test Step rather than a
  multi-minute video;
- the second reviewer for the second review, only when Codex is not set up
  (see `stages/second_review.md`);
- the lane, the feature flag and how the evidence is shared (below).

## The lane: plan as much as a mistake would cost

Before the sign-off, weigh the story by its expected pain: how likely is this
to change later, times how hard it is to change then. Propose one lane with
your reason; the human decides.

| Lane | When | What it changes |
| --- | --- | --- |
| `light` | copy, styling, a contained fix; cheap to redo | grill only what blocks; one task is fine; small diff budget |
| `standard` | a feature in existing structure | the normal grill |
| `heavy` | schema, public API, data migration, money, auth, anything hard to undo | every hard decision below is put to the human one by one, a feature flag is the default, a flow chart is required |

- **Hard decisions.** List what is costly to change later (a column and its
  type, an API shape, a migration's direction, an external contract). Do not
  spend the human's attention on the colour of a button; do get these right.
  Each one is in *How (Proposed)* and named at the sign-off.
- **Feature flag.** Ask whether the change ships behind a flag. With a flag,
  the matrix has a check for both arms (flag on, flag off).
- **Diff budget.** Each lane has one (`graph.json`, `lanes`), in lines of
  code: test files are reported beside it, not counted against it, because a
  test is sized by the behaviour it protects (test review judges that). The
  quality gate flags code over the budget: a story that outgrows its lane is
  split or re-signed, not quietly grown.
- **The lane meets the diff.** The lane is proposed from the story text; the
  quality gate checks it against what was built. A story outside `heavy` whose
  diff touches a migration, a schema file or a path that names auth, billing or
  payments raises the `lane` signal (`stages/quality.md`): re-signed into
  `heavy`, or accepted with why it is not hard to undo.

## The sign-off page: one place to read and approve

A wall of text is signed without being read, and the same plan in the chat and
on a page leaves the human not knowing where to look. So the plan is shown in
one place: the board's sign-off page. You write its content as data; the board
draws it the same way every run, and the human approves on it.

Write `.start-story/<story>/signoff.json`:

```json
{
  "goals": [{"step": 1, "text": "one line: what the user gets", "proof": "browser check"}],
  "actor": "who does this: a signed-in parent, an admin, the nightly import job",
  "lane": {"lane": "standard", "why": "<likelihood × cost of change>", "flag": "<flag name>"},
  "risk": {"blast_radius": "low", "behavior": "medium", "undo": "low", "evidence": "low", "sensitivity": "low", "novelty": "medium", "dependencies": "low"},
  "branch": "<story branch>", "base": "<base branch>",
  "map": {},
  "decisions": [{"title": "…", "chose": "…", "then": "what follows from it", "over": "the alternative", "over_then": "what would follow from that", "why": "…", "advisor": "only where the advisor disagreed: what it would do, and why"}],
  "out": ["what this story does not do"],
  "assumptions": ["what you assumed instead of asking"],
  "screens": [{"title": "Toggle, on", "url": "<Figma frame or prototype link>"}],
  "terms": [{"word": "shelf", "code": "ReadingList (app/models/reading_list.rb)", "not": "the Shelf component of the design system"}],
  "setup": [{"label": "Browser for verify", "value": "Chrome", "same": true},
            {"label": "Test data", "value": "bin/rails runner script/seed.rb", "ask": "Is this the right seed?"}]
}
```

- **Short on purpose.** One line per goal, two sentences per decision, at most
  six lines of scope. The script refuses more. The whole description stays on
  the PR, one link away; the page is what a human needs to approve it.
- **`map`** is the planned map: read `stages/map.md` and have the advisor
  write it. Required in the `standard` and `heavy` lanes.
- **`decisions`** are the hard ones from the lane, each with what it was
  chosen **over**. Each is a card the human can answer without reading the
  plan: `then` and `over_then` say what follows from each option (what it
  costs now, what later work builds on it, what undoing it takes), in words
  that need nothing the card has not said. The page offers *OK*, *Take the
  alternative* and *Something else…* on every one. In the `heavy` lane `then`
  and `over_then` are required and the human confirms each decision before
  the page lets them approve.
- **`risk`** is the change read seven ways, each `low`, `medium` or `high`:
  `blast_radius` (how much of the product a mistake reaches), `behavior` (how
  much existing behaviour changes), `undo` (how hard it is to take back once
  shipped), `evidence` (how little will prove it works: `high` is "hard to
  test"), `sensitivity` (money, auth, personal data), `novelty` (new to this
  codebase or to you) and `dependencies` (other teams, services, migrations
  that must line up). The page draws it beside the lane. There is no overall
  level and you do not sum it: the lane stays your proposal and the human's
  call. Required in the `heavy` lane; the script refuses a `light` lane whose
  `blast_radius`, `undo` or `sensitivity` reads `high`.
- **`actor`**: who does what the goals describe, in one line. A story that
  never says whether a parent, a teacher or a job acts is the gap reviewers
  find last; the script refuses a page without it.
- **`out` and `assumptions`**: what is left out, and what you assumed. A human
  approves with confidence when they can see the edges. In the `standard` and
  `heavy` lanes `out` names at least one thing: where the story ends. An
  assumption is what you inferred and nobody confirmed (not what the code or
  the docs say): each one is a question the human answers by approving.

**The story the plan stands on.** Before the sign-off, run `LOOP story`: it
reads the story (Shortcut, GitHub, or the words a task was started with) and records its text as the one the plan
is signed on. The contract does not pass without it. When the story cannot be
read (no token, an outage), record why: `LOOP story --unavailable "<the
error>"`; nothing can then tell whether it changed, and the report says so.
The push reads it again (`stages/push.md`).
- **`terms`** (optional): where the story's nouns differ from the code's
  names, or mean two things, agree the words now: the story's word, what it is
  in the code, and what it is not, one line each, at most eight. The advisor's
  `contract` job names the ones that are ambiguous or map to another name.
  Leave it out when the words already match; the page then shows no such part.
- **`setup`** holds the run's practical answers (repository, browser, where
  verify tests, test data, second reviewer, how browser evidence is shared:
  `pr`, `artifact` or `none`). Run `LOOP last-setup` first: what the last run
  here used is carried over with `"same": true` and not asked again. Give a
  row `"ask"` only when the human must answer it; the page opens those.
  An `ask` is a question about the value shown in its row (the page answers it
  with *As shown* or *Something else…*, and Approve waits for it); any other
  question is a decision.
- The user flow as a state chart is still saved as
  `.start-story/<story>/flow.md` (required in the `heavy` lane and for any
  story with more than one screen); the report shows it. It is not on the page.

```bash
LOOP signoff .start-story/<story>/signoff.json   # refuses what is too long or incomplete, and names it
LOOP wait contract human "sign-off, version <n>"  # the version it printed
```

Then tell the human one thing in the chat: that the sign-off is ready, ending
with the line `LOOP wait` printed (`Needs you on the board: <url>`). No
summary of the plan, no list of questions: the page has them. Start
`LOOP await-human` in the background and end the turn.

- **Approve** arrives as `human: yes`. It also covers committing and pushing
  to this one story branch, as the page says. The board has recorded the click
  for this version of the page; you record nothing.
- **Request changes** arrives as `human: no — <text>`, one line per decision
  or setup row they marked and whatever else they wrote. A `Run setup "<label>": …`
  line becomes that row's value, and its `ask` goes. `LOOP start contract`,
  rework the description and `signoff.json`, record it again (`LOOP signoff`
  keeps the version before, and the page marks what changed) and wait again. Do not
  argue a no in the chat; answer it on the page.
- A human who answers in the chat instead is answering the same question:
  take it the same way. A yes in the chat is recorded in their words:
  `LOOP signoff --approved "human: <their words>"`. The report then says the
  approval is your record of what they said, not a click.

**Asked is not approved.** `LOOP pass contract` is refused until the human's
yes to this exact version is on record: the board's own note of their click,
or the chat approval you recorded. An answer to an earlier version does not
count for a reworked one, and a Request changes on the board is not overruled
from the chat: rework the plan and put the new version to them.

After approval: `LOOP start contract`, record the branch and the base, then run start-story's
execute step — where it pushes, run `PUBLISH` instead (a raw push is refused)
— check the branch out, and record the rest:

```bash
LOOP batch '[
  ["put","branch","<branch>"],
  ["put","base","<base branch>"],
  ["put","title","<story title>"],
  ["put","pr","<number>"],
  ["put","story_url","<url>"],
  ["checks","set","[{\"id\":\"1-desktop\",\"step\":1,\"case\":\"desktop\"},{\"id\":\"1-mobile\",\"step\":1,\"case\":\"mobile\"}]"],
  ["put","lane","{\"lane\":\"standard\",\"why\":\"<likelihood × cost of change>\",\"hard\":[\"<decision>\"],\"flag\":\"<flag name>\"}"],
  ["put","evidence_sharing","pr|artifact|none"]
]'
```

Then, as its own call (a stage move is never part of a batch):

```bash
LOOP pass contract "signed off, draft PR <number>"
```

One call records all of it, in order; a refusal names the entry and what did
not run. `branch` and `base` are recorded before the first `PUBLISH`: the
branch does not change after publishing, and the base says which branch the
story must never be pushed to. `story_url` is the story's web link (its
Shortcut `app_url`); the board links the title to it. In the lane, `"hard":[]`
and `"flag":false` when there are none.

`PUBLISH` checks the destination before it writes anything: the remote's push
URL must be the run's repository (`git@github.com:owner/name` and
`https://github.com/owner/name` are the same repository; a fork or any other
repository is refused), and the story branch may be neither the base nor the
repository's default branch. If it refuses, tell the human what it said; do
not change the remote or the recorded repository to get past it.

**A check of a designed screen names its design.** When the story links a
Figma frame for the state a check shows, add `"design":{"kind":"figma","url":"<frame link with node-id>"}`
to that check; with no Figma frame but a prototype (a Figma prototype, an HTML
or Artifact mock-up), `"design":{"kind":"prototype","url":"<prototype URL>"}`.
Figma wins over a prototype. A link to a whole file is not a frame: ask which
frame shows the state. Verify then compares the page with that design, and a
deviation fails the check. A Figma design needs the Figma MCP in this session
(`/story-loop setup` names it); no access → `LOOP wait contract human` before
sign-off, not a surprise in verify.

The check list is the denominator of verify: the verifier reports every id
exactly once. It can change until verify passes (`LOOP checks set` again, when
the human agrees); after that only by going back to build. Once the contract is
signed, dropping a check needs their words as the last argument
(`LOOP checks set '<list>' "human: <their words>"`); so do dropping or changing a
required suite (`LOOP verification set`) and moving the story to another lane
(`LOOP put lane '<lane>' "human: …"`). A change while
verify is running needs `LOOP start verify` again: results written for the old
list do not count for the new one, even where the ids are the same.

The run records its GitHub repository at `init` (the issue's, or the origin
remote's) and every GitHub step names it explicitly. When it could not be read
(`LOOP json repo` prints `null`), set it once: `LOOP put repo <owner/name>`.
A PR from a fork is not supported: the publisher and the GitHub steps work on
one repository.

Skip start-story's hand-off question; this run is the hand-off.
