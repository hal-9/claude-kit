# story-loop

**One command takes a Shortcut story or a GitHub issue to a reviewed pull request, through one review round with Copilot and your colleagues.** You approve the plan at the start and merge at the end. In between, agents build and check the change, and scripts decide whether each step is done: a stage passes on evidence for the exact code, not on an agent saying so.

https://github.com/user-attachments/assets/8fd32352-b685-4285-bec4-0ec235eb44a2

```
/story-loop setup           # check this machine and repo first
/story-loop SC-12345        # a Shortcut story
/story-loop gh-123          # a GitHub issue (or paste its URL)
/story-loop continue        # the active run, or the one parked at its review (name a story when several are)
```

> **Status: 0.30, experimental, in a supervised pilot.** What has been checked, and how:
>
> - **Fixture tests** (`node --test tests/*.test.mjs`): the scripts against real git, bare repositories standing in for GitHub, a fake `gh` and a fake `claude`.
> - **By hand:** the board in a real browser.
> - **Real stories:** a handful of supervised runs in one private repository, on versions up to 0.23. What was added since has run in fixtures only.
> - **Not done:** repeated live trials with graded results (eval layer C, below).
>
> Use it supervised, on a feature branch, and review and merge as you would any PR. A green test suite does not make it bulletproof.

## The run

```mermaid
flowchart LR
  A[1 Contract] --> B[2 Build] --> Q[3 Quality gate]
  Q --> E[4 Second review] & C[5 Test review] & D[6 Browser verify]
  C & D & E --> F[7 Push]
  F --> I[8 Report] --> R[9 Review] --> K[10 Retro]
  R -. "waiting on people: parks; /story-loop continue" .-> R
```

Stages 4 to 6 run side by side on the same commit. Any stage after Build can send work back to Build.

### The ten stages

Each stage name links to the instructions the agent follows for it. The agent does not load them all at the start: `loop.mjs start <stage>` names the stage's file, so it is read when the stage begins and again after the agent's context was compacted.

| # | Stage | What happens | It passes when |
| --- | --- | --- | --- |
| 1 | [Contract](skills/story-loop/stages/contract.md) | The agent drafts the PR description from the story or issue and asks about real gaps. An advisor on a stronger model reads the plan against the lessons and hard decisions of earlier runs. Where the agent disagrees with it, the advisor answers the evidence once before the human sees the point. In the standard and heavy lanes Codex, when set up, checks the plan's claims about the code in parallel and predicts what it would build, so a wrong premise or an ambiguous line is found before the build. The agent proposes a lane and shows the plan on one page. | This version of the plan was put to you on that page, and you approved it. A draft PR carries the plan; the lane, the hard decisions, the browser checks and the feature-flag answer are recorded. |
| 2 | [Build](skills/story-loop/stages/build.md) | The plan is split into tasks. In the standard and heavy lanes, a worker that has not seen the plan first writes one failing acceptance test per Test Step. Workers on Haiku, Sonnet or Opus then build test-first, each told which existing file to copy. The conductor reads every diff, not the worker's report. | Every task is accepted and committed, and each suite the contract requires has passed through the script's own runner on this code. |
| 3 | [Quality gate](skills/story-loop/stages/quality.md) | The repo's linters run on the changed files, and the diff is read for signals: a linter switched off, a skipped test, a comment excusing a shortcut, tests deleted or weakened, a changed acceptance test, code over the lane's budget, a hard-to-undo path in a story that is not `heavy`. | Lint exits 0 for this exact code, and each signal is removed or accepted with a recorded reason. |
| 4 | [Second review](skills/story-loop/stages/second_review.md) | A model from another vendor tries to break the change: Codex by default, any reviewer CLI you name, or a fresh Claude on another model. Beside it run a standards angle (the repo's documented rules and common smells) and every review angle the repo defines in `.devloops`. | Every finding has a severity and a verdict: fixed with its commit, rejected with a reason, or parked for you. One finding per defect, however many sources named it. |
| 5 | [Test review](skills/story-loop/stages/test_review.md) | Mutation testing on the diff: each changed line is broken on purpose in a throwaway copy, to see whether a test fails because of it. New tests are read for redundant ones. | Every mutant of the diff is accounted for: killed, or left with a recorded reason. No run is inconclusive. |
| 6 | [Browser verify](skills/story-loop/stages/verify.md) | An agent that has seen neither the code nor the plan runs every check you approved in a real browser: per Test Step, the viewports, locales, user types and flag arms that can change the outcome. A check that names a Figma frame or a prototype is compared with it. | Every approved check is reported exactly once as a pass, with the URL it ended on and a real screenshot, for this code. |
| 7 | [Push](skills/story-loop/stages/push.md) | The checked commit is published to the story branch, and nothing else. | Every gate still holds for that commit, and the remote reads back at it. |
| 8 | [Report](skills/story-loop/stages/report.md) | The PR leaves draft, and Copilot and your reviewers are asked at once, so they read while CI runs. Once required CI is in, one report comment is posted: what needs your decision first, then the flow chart and the evidence. The walkthrough and a cleanup list of what the change leaves for later are recorded. | Required CI is green on the final commit, the PR is ready and Copilot asked, the report is confirmed on the PR, the walkthrough covers that commit, and everything deferred has an entry. |
| 9 | [Review](skills/story-loop/stages/review.md) | Every comment from Copilot and from people is triaged the same way and answered on its thread; a real defect goes back to Build, and Copilot is asked again after a fix until it has nothing to add (three times at most). While it waits on people, a background watcher looks at the PR for 30 minutes, then the run parks and frees the checkout; `/story-loop continue` brings it back. | Copilot's review is in (or its silence recorded), every comment has a settled finding, and the PR was approved, merged or closed. |
| 10 | [Retro](skills/story-loop/stages/retro.md) | Once, after the review: a lesson is named for every correction, every reviewer's comment and every recorded piece of friction, each with the kind of check that would catch it next time. A check a machine runs is preferred to a sentence an agent has to remember. | Nothing corrected or recorded is without a lesson. The run's line goes to the ledger and the run ends. |

### Side by side, and going back

- **Evidence belongs to one exact code tree.** A later change to the code makes it stale, and the stage runs again. A commit that changes only tests keeps the browser passes (marked *carried*); the new tests get a review of their own, and every mutant runs again.
- **In the first round the second review goes first.** It is the stage that most often sends work back, and a round back discards the mutants' and the browser's work. So the conductor is told to start the other two once the review's triage sends nothing back, and all three at once for a `light` story. This order is an instruction, not a gate.
- **A small change gets a small review.** When what changed since the last review is at most a quarter of the branch's lines, the second review reads only that change, whichever stage sent the round back.
- **Two rounds back, then no more.** The script refuses a third. What is still open is parked and heads the report; only a blocker stops the run. A change you ask for yourself does not count toward the two.

### Lanes

At sign-off the agent proposes a lane by what a mistake would cost: how likely the change is to need changing later, times how hard that would be. You decide.

| Lane | For | Code budget | Mutants per call, by default | Also |
| --- | --- | --- | --- | --- |
| `light` | copy, styling, a contained fix | 150 lines | 25, JavaScript and TypeScript files only | |
| `standard` | a feature in existing structure | 600 lines | 25 | a planned map at sign-off, blind acceptance tests |
| `heavy` | schema, public API, data migration, money, auth, anything hard to undo | 1,500 lines | 60 | you confirm each hard decision one by one, each with what follows from it; the risk chart is required; a feature flag is the default; a flow chart is required |

A plan whose risk chart reads high on blast radius, undo or sensitivity is refused in the `light` lane. Test files do not count against the budget. The quality gate holds the lane to the diff in two ways: code over the budget raises `size`, and a migration, a schema file or a path that names auth, billing or payments in a story that is not `heavy` raises `lane`. Each is accepted with a recorded reason or the story is re-signed, and both head the report's list of what needs your decision.

## What stays yours

- **The plan.** Nothing is built before you approve it on the sign-off page.
- **Decisions.** A design or scope question is parked for you and listed first in the report. A note of yours that contradicts the plan stops the run until you answer.
- **Approval and merge.** The run never approves and never merges. Hooks refuse both.
- **What gets filed.** Issue drafts for lessons and for cleanup are filed only on your yes.
- **Building the checks.** The retro proposes them. Each one is its own story, started by you.

The run waits for you at two points only: the sign-off and the review. While the review waits on people, the run parks and the checkout is free. Anywhere else it may wait only for what makes going on impossible or unsafe, such as no browser it can reach, a remote that moved under it, or required CI checks that GitHub will not show.

## How it learns

Every run writes one line to the repository's ledger (`.git/story-loop/ledger.jsonl`, shared by every worktree), also a run that was dropped half way.

```bash
node <plugin>/skills/story-loop/scripts/loop.mjs ledger
```

| What | How |
| --- | --- |
| **Lessons** | The retro names one for every finding that was fixed, every round sent back, every comment from a human reviewer whatever its verdict, and every recorded friction item. A lesson has a pattern slug and the kind of check that would catch it: `lint`, `type`, `test`, `api`, `tooling`, `review`, `feature-map`, `factory`, `prose` or `none`. Slugs are a closed vocabulary: a slug the ledger does not know must be marked new, so a new spelling cannot hide a recurrence. |
| **Friction** | What went wrong without being corrected. Every run counts failed tool calls, guard denials and refused commands, and workers and the verifier end their reports with what was wrong, missing or slow. `loop.mjs friction` shows both at the retro. |
| **Into the next plan** | The contract stage hands the advisor the lessons (`ledger --lessons`) as known pitfalls and the hard decisions of earlier stories (`ledger --decisions`), with what a plan first proposed where you changed it at sign-off. A plan that contradicts an earlier decision has to name that at sign-off. |
| **Into work** | A pattern seen in two runs, or any lesson a machine can check, is drafted as a GitHub issue with `github.mjs promote <pattern> --dry-run` and filed on your yes. A later run can take that issue like any other. A lesson about story-loop itself (`factory`) is never filed in your repository; its draft is printed. |
| **Did the check hold** | `loop.mjs handled <pattern> "<PR>"` records where a check landed; `promote` does it on its own when the issue was closed as completed. A later run that hits the pattern again is flagged: the check did not hold. |
| **Did a change to the loop help** | The ledger opens with one block per story-loop version: runs, rounds back per run, tokens per run (median), the share spent checking and failed tool calls per run, each with its run count. A second block compares like with like (version, lane, done or dropped): tokens split into fresh input, cache reads, cache writes and output, working time with parallel stages counted once, and the human's waits apart. A run without data is counted as unknown, not as zero. |

It also prints where runs go back, how often each worker tier is returned, how often each review source's findings were fixed, and which programs fail most. A review angle whose findings are fixed less than one time in five over three runs is noise, and the retro proposes tightening or dropping it. Only a noisy angle that also earns fewer than one fix a run moves to the smaller model, and a tightened prompt must keep catching what the angle had fixed.

What it does not do: nothing scores finished runs on its own, nothing replays old tasks against other models, and no agent opens a PR against the loop's own instructions.

## The board

A local page with no build step and no requests to the outside: its two fonts ship with it. The run starts it and prints its address. Whenever a stage waits for you, the agent's message ends with `Needs you on the board: <address>`, and the board opens in your browser if no page of it is open.

| Part | What it shows |
| --- | --- |
| Stage graph | The ten stages with the current one live, and an arrow with its reason when work goes back. Below it: who is working on what, and the tasks. |
| Sign-off page | Opens when the plan is ready: what you get (one line per Test Step), the planned map, the hard decisions with what each was chosen over and what follows from either choice (**OK**, **Take the alternative** or **Something else…**), a risk chart of seven readings with no overall score, the story's words where they differ from the code's names, what is left out, and the run's setup (a setup question is answered with **As shown** or **Something else…** before Approve). **Approve** or **Request changes** there; a reworked version marks what changed. |
| Question cards | When the run asks you something outside the sign-off, it can put the choices on a card: where things stand, two to four options that each say what happens next, the one the agent would take marked, and **Something else…** for your own words. |
| Review findings | How many are settled, by verdict, and the ones that need your call. |
| Tested in the browser | Every check against the matrix you approved (1 of 20, never 1 of 1), with its screenshots and, where the browser can record, a GIF of the journey. |
| The change | Files and lines by area, and the mutants killed. From the report stage on, the walkthrough. |
| The learning loop | Before the retro, the pitfalls earlier runs taught. After it, this run's lessons and how many runs hit each. |
| Usage | Tokens by stage and model, their cost at Claude API list prices and, once the ledger holds another run, a comparison with the usual run. |
| Log | Only for a run started with `--diagnostics`: every recorded event. |

**The walkthrough** lets you follow a change you may not read line by line. It has two levels:

1. **The map.** The components in layers, each new, changed or untouched, the calls between them, and one flow per Test Step. A component says what it does, why it sits there, where the codebase already does it that way, and which pattern it is with what that costs here. Whatever differs from the signed plan is marked with its reason. Patterns and practices come from a catalog of about 170 entries with their sources; add your own in `.devloops/patterns.json`.
2. **The code.** One chapter per Test Step, with a note beside each block of lines. Every note says whether it is proven (naming the test, browser check or killed mutant), the agent's reading, or a risk for you to look at. A dot in the margin shows whether a test fails when that line changes. It ends with a short quiz.

**Talking to the run**

- Under any change, finding or check you can write a note: "this is wrong", "do it differently". A working agent picks it up at its next step. For an idle one, **Copy handover note** gives you the text to paste. A note stays open until the agent has handled it.
- Only you can answer. Approve, Request changes and notes carry a token that only the page the board served has, and a hook keeps every agent off the board's address. Approve asks once more, naming the branch it lets the run push to.
- States are honest: evidence from older code is marked stale, a stage that cannot go on says why, and a lost server shows a banner and takes no answers.
- **Steering.** **Pause** (next to the conductor's status) stops the run at the next safe point: the step in progress finishes and may pass, but no stage starts. Hover a stage that has not started and **Hold here** stops the run just before it. The loop enforces both, not the agent's memory. A directive shows as a flag on the track where it takes effect, dashed while it waits for that point and solid once it holds the run; then the headline reads *Paused.* and **Resume** wakes the agent. Each directive's history (queued, in effect, released, withdrawn or rejected, with times) is under *Your notes*. In chat: `loop.mjs steer pause | hold <stage> | resume | withdraw <id>`.
- **Parked runs.** A run waiting on its reviewers is listed with what came in since it parked (*3 new · Copilot 1, Anna 2 · approved*, read from the PR every five minutes) and its `/story-loop continue <story>` line to copy.
- With three earlier runs in the checkout, a running stage shows how long it usually takes.
- The tab's icon gets a dot while the run needs you, and **Notify me** adds a desktop notification. `#signoff`, `#walkthrough`, `#findings`, `#checks`, `#lessons`, `#usage` and `#log` open that page directly.

**Without a live run**

```bash
node skills/story-loop/board/server.mjs --demo                              # a scripted run in about a minute, at http://127.0.0.1:4317
node skills/story-loop/board/server.mjs --replay sc-12345 --root <repo>     # play the newest ended run of a story back, stage by stage
node skills/story-loop/board/server.mjs --root <repo> --export review.html  # one read-only page for a reviewer who is not at your machine
```

The replay plays into a scratch folder, never into the repo's `.start-story`. The export holds the run, the map and walkthrough with the code at the published commit, and every screenshot and clip.

## Get started

### 1. Install

```
/plugin install story-loop --marketplace hal-9/claude-kit
```

Start a new Claude Code session afterwards, so the hooks load.

Developed and tested with Claude Code 2.1.317. The plugin needs plugin hooks for `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Stop`, `SubagentStart`, `SubagentStop`, `SessionStart`, `SessionEnd`, `PreModelSwitch` and `PostModelSwitch`, `session_id` (and `agent_id` for workers) in hook input, plugin-defined agents with a fixed model, and `claude -p --tools` for the board's explainer. On an older version some of these do nothing, silently: the run still works, with weaker guards.

<details>
<summary>In T3 Code or Orca</summary>

Both are front ends that run the agent CLI you already have; story-loop follows the agent, not the app. Orca runs the real CLI. T3 Code starts Claude with your user, project and local settings, so the plugin, its agents and its hooks load. One catch in T3 Code: a custom Claude home (or a different `CLAUDE_CONFIG_DIR`) drops your user settings, and story-loop with them. Leave that setting empty, or enable story-loop in that home's `settings.json` too. In Orca each agent has its own worktree, so two agents on the same story start two separate runs.

</details>

<details>
<summary>In Codex CLI</summary>

The conductor then runs on gpt-6 Sol or Astra; another model gets a warning. Codex does not load the plugin's agents, so install them once, and again after updating story-loop:

```bash
node <plugin>/skills/story-loop/scripts/codex-agents.mjs   # writes them to $CODEX_HOME/agents (default ~/.codex/agents)
```

`/story-loop setup` checks they are there. The second reviewer is then Claude (`claude -p`), the other vendor.

</details>

<details>
<summary>In pi</summary>

story-loop is also a [pi](https://pi.dev) package: the skill plus an extension that hands pi's events to the same hook, so the push guard, the stop gate, ownership and the board work as in Claude Code. Clone this repo and install the folder:

```bash
pi install <path to claude-kit>/flows/story-loop
```

pi has no agents of its own. The extension adds a `story_loop_agent` tool that runs story-loop's agents as child pi processes, named by role (`worker-small`, `worker-medium`, `worker-large`, `worker-max`, `verifier`, `angle`, `advisor`). Each runs on the session's model unless you pick one in `~/.pi/agent/story-loop.json`:

```json
{ "models": { "advisor": "anthropic/claude-fable-5-2", "worker-small": "github-copilot/claude-haiku-4.5" } }
```

Any model can conduct; one story-loop was not tested with gets a warning. Two gaps: pi has no MCP, so the verifier needs Playwright's CLI (it asks first), and pi cannot refuse a model switch, it only warns.

</details>

<details>
<summary>In Cursor</summary>

story-loop is also a Cursor plugin: the skill, its agents as Cursor subagents, and hooks that hand Cursor's events to the same hook. Clone this repo, link the folder into Cursor's local plugins, then reload the window:

```bash
ln -s <path to claude-kit>/flows/story-loop ~/.cursor/plugins/local/story-loop
```

For the Cursor CLI, pass the folder instead: `cursor-agent --plugin-dir <path to claude-kit>/flows/story-loop`.

The agents are named by role with a prefix (`story-loop-worker-small`, `-worker-medium`, `-worker-large`, `-worker-max`, `-verifier`, `-angle`, `-advisor`) and run on the chat's model. Any model can conduct; one story-loop was not tested with gets a warning, which the conductor passes on. Three gaps: Cursor sends no event when you switch models mid-run, so there is no warning then; its stop hook cannot show the board's address, so the conductor gives it; and the ledger's token counts read Claude Code transcripts, so Cursor runs show none.

</details>

### 2. Let it check your machine

In the repo you work in:

```
/story-loop setup
```

It checks every prerequisite, says what is missing and what it is for, and walks you through each fix. It installs nothing behind your back and never asks you to paste a password. The check also runs alone: `node <plugin>/skills/story-loop/scripts/doctor.mjs` (add `github` when your stories are GitHub issues).

### 3. Run a story

```
/story-loop SC-12345        # a Shortcut story
/story-loop gh-123          # a GitHub issue (or paste its URL)
/story-loop add a dark mode toggle to the settings page   # no ticket: the words are the story
```

- **Without a ticket.** More than one word that is not a story id starts a run from those words. The agent grills harder before the sign-off, and a question is answered outside the loop: a run ends in a PR. Research or a plan you want kept in the repository is a change like any other, and its document is the PR.
- **Model.** Switch the session to Opus 5.5 first (`/model`): the conductor was tested on it. Another model still runs, with a warning when the run starts.
- **A lean session.** The conductor takes about 400 turns, and each one re-reads everything the session started with. Turn off the chat connectors a run does not use (Slack, Gmail, Drive, Calendar, meeting notes) before you start; the run warns when the session starts above 60k tokens.
- **First run.** Pick a small story with a page to test.
- **A new session.** A run belongs to the session that drives it. Run `/story-loop` again in the new session: it takes the run over once the old session has been quiet for 15 minutes, or at once when you say so.
- **A second story.** While one run is active, `/story-loop SC-12346` sets up a worktree beside the checkout (`<repo>-story-loop/sc-12346`) with the untracked files `.devloops` lists for it, `node_modules` linked, and its own board and app ports. Open a new session in that folder and run the command there. Both runs write to one ledger. When the test database is shared it says so: the two runs must then not run Rails specs at the same time.

<details>
<summary>4. Record a run (optional, for the pilot)</summary>

To study a run afterwards, ask for a recorded one: `/story-loop SC-12345 and record diagnostics`. It is off by default. By hand, in the repo:

```bash
node <plugin>/skills/story-loop/scripts/loop.mjs init SC-12345 --diagnostics        # from the start
node <plugin>/skills/story-loop/scripts/loop.mjs diagnostics on                     # or part way; what came before is marked missing
node <plugin>/skills/story-loop/scripts/loop.mjs diagnostics status
node <plugin>/skills/story-loop/scripts/loop.mjs diagnostics export                 # the active run
node <plugin>/skills/story-loop/scripts/loop.mjs diagnostics export --run <run id>  # any earlier run
```

The export is one folder: `summary.md`, `manifest.json`, `events.jsonl`, the run state and the run's files with their hashes. Give it to an agent and have it read `summary.md` first; that file ends with the prompt for the analysis. Add `--screenshots` to include the browser screenshots.

- Recording changes no decision. If a record cannot be written the run goes on, warns once, and the export says the recording is incomplete.
- Secrets (tokens, passwords, cookies, credentials in URLs) are redacted before anything is written. Full transcripts are never recorded.
- Nothing is uploaded or posted. It stays under `.start-story/<story>/diagnostics/<run id>/`, which is gitignored with the rest of `.start-story/`.
- It says what it does not know (a tool call with no recorded end, a helper that never reported) and does not fill it in.

</details>

## What you need

`/story-loop setup` checks these. A blocker stops a first run; a warning is named once with when it matters.

| Checked | For | Get it |
| --- | --- | --- |
| Node 20+ | every script | `brew install node` |
| A git repository | the loop works on a story branch of it | run it in the repo the story belongs to |
| GitHub CLI, signed in | the draft PR, the push, Copilot's review | `brew install gh`, `gh auth login` |
| Shortcut CLI 5+ (Shortcut stories only) | reading the story, moving the card | `npm i -g @shortcut-cli/shortcut-cli`, `short install` |
| `start-story` skill in the repo (Shortcut stories only) | the contract stage | synced with the shared skills |
| `modern-web-guidance` skill | front-end briefs carry current web-platform patterns; the hook refuses a brief that names HTML, CSS or client-side JS files until it has run | `npx skills add GoogleChrome/modern-web-guidance` (Claude Code, global) |
| `.start-story/` gitignored | run files and screenshots stay out of the PR | one line in `.gitignore` |
| Signed commits, if the repo requires them | the publisher refuses unsigned commits when signing is on; setup signs a throwaway commit to prove it works | the repo's signed-commits guide |
| `claude` CLI signed in on its own (warning) | the board's explanations and quiz; the desktop app's session does not carry over | `claude auth login` |
| Figma MCP, signed in (warning; stories that link a Figma frame) | verify compares the page with the frame its check names; build reads sizes and colours from it | `claude mcp add --scope user --transport http figma https://mcp.figma.com/mcp`, then sign in from `/mcp` |
| A test database per mutant slot (warning; Rails) | mutants four at a time instead of one | name the test database after `TEST_ENV_NUMBER` |
| Codex plugin, signed in (warning) | the strongest second review: a model from another vendor. Without it a fresh Claude on another model reviews, which is weaker, and the report says which reviewer was used | `/plugin marketplace add openai/codex-plugin-cc`, `/plugin install codex@openai-codex`, `/codex:setup` |

No script can see the rest. Setup tests the first two in the session and asks you the others:

| Needed | For |
| --- | --- |
| The session runs on Opus | the model the conductor was tested on; another one gets a warning |
| A browser the agent can drive | browser verify: Chrome with the Claude extension, or the BrowserOS app running |
| A test user in that browser | logging in on previews and staging; the agent does not type passwords on non-local sites |
| Copilot review enabled on the repo | the Copilot review |
| The app boots in the test environment, started from the checkout | a browser check says something about the code under review only when the page is served from it; a staging site usually still has older code at that point, and a deployment counts only when it reports the commit it serves |

Optional: a linter for the files you change. The quality gate runs it; without one the gate reads the diff for signals only.

No browser reachable? The loop does not skip the browser check. It stops and asks you to start one.

## Who thinks with what

| Role | Model | Why |
| --- | --- | --- |
| Conductor: runs the loop, keeps the overview, checks every result | Opus 5.5 | care and overview, at half Fable's price per token |
| Advisor, read-only: the contract, the map, triage of serious findings, the retro, the fallback reviewer | Fable 5.2 | the few calls where one wrong judgment costs a build round or ships a bug |
| Hard or delicate tasks, the browser verifier, review angles | Opus (max effort for the hardest) | needs care, not the overview |
| Standard feature work | Sonnet | clear requirements, few files |
| Mechanical edits, running suites | Haiku | nothing to decide |

The delegation is enforced: the workers carry their model in their definition, and a hook refuses any other agent type. The conductor's model is your call. A run started on another model, or a switch away from Opus mid-run, goes ahead with a warning that the loop was not tested on it. The guards hold on any model; how well the contract, triage and review are judged does not. The models are a few lines in `skills/story-loop/scripts/graph.json`.

One limit: Claude Code tells hooks the session's model only at session start and on a switch. If it reports neither, the check cannot see the model and lets the run start.

## What it guarantees, and where each guarantee ends

Hooks and scripts stop accidents and the plain spelling of a command. They read command text, so a disguised command (`sh -c "$(…)"`) or a write through another tool can get past them, and a `git reset --hard` or a checkout of another branch is not refused (the gates notice the changed code afterwards). They hold for the session that owns the run and for any session on the story branch in that checkout; an ended run guards nothing. The firm boundary is on GitHub: branch protection and required reviews on the base branch.

| story-loop will | Where that ends |
| --- | --- |
| Publish only the story branch of the run's repository: no force, no tags, never the base or the default branch | Only github.com remotes are recognised. A host alias, GitHub Enterprise or a fork is refused, not supported |
| Never merge or approve, and take the PR out of draft only through its guarded step | A hook that reads command text can be got past on purpose; branch protection is the firm boundary |
| Pass a stage only on evidence for the exact code, and decide every gate again when the code, the base, the lane or the check list changes | The agent writes the evidence files. The checks catch what is missing, stale or not a real image, not a forgery |
| Ignore a result that finishes late or belongs to an earlier attempt | A push or a comment that already reached GitHub stays there |
| Count a browser pass only for the reviewed code | A local server is the agent's word that it runs this checkout. A deployment nothing ties to the code passes only on your word, and is marked |
| Count a mutant as killed only when the test runner's report attributes the failure to it, in two runs | Mutants are textual, reports are read for four test runners, and templates and styles are not mutated |
| Decide every quality signal: removed at its cause, or accepted with a recorded reason | Signals are textual patterns and path names. They do not see a bad design |
| Lose no review finding and no reviewer comment: each is triaged before its stage passes | Completeness, not correctness. Replies inside a thread and comments written after the last fetch are not seen |
| Call CI green only for the required checks, from the producer the policy names, on the published commit | When GitHub does not show the policy, the required list is your word |
| Leave a lesson for every correction, every human reviewer's comment and every recorded friction item, and an entry for everything deferred | Whether a lesson is right, and whether its check or the cleanup ever gets built, is not checked |
| Keep one conductor per run, and lose no state or note between sessions | Local processes only. One silent tool call of 15 minutes lets the lease expire |
| Open the build only after your yes to this version of the plan is on record, never skip the second review, and skip the browser check only on your word | Your click on the board is recorded by the board itself. A yes in the chat, like every `human:` reason, is the agent's record of your words, not proof; the report says which it was |

[GUARANTEES.md](GUARANTEES.md) has each of these in full: how it is enforced, by which script, and every limit.

## How it is built

| Part | File | Does |
| --- | --- | --- |
| Stage graph | `skills/story-loop/scripts/graph.json`, `loop.mjs` | the only moves that exist and the evidence each pass needs; state in `.start-story/active.json` |
| Conductor | `skills/story-loop/SKILL.md`, `stages/*.md` | the instructions the agent follows: what holds in every stage, and one file per stage, read when the stage starts |
| Stop gate | `scripts/hook.mjs` (Stop) | the session cannot end while a stage is pending; at the fourth stop without progress it records the stage as blocked |
| Guard and ownership | `scripts/hook.mjs` (PreToolUse), `scripts/lease.mjs` | see *What it guarantees* |
| Publisher | `scripts/publish.mjs` | the only push of a run |
| GitHub steps | `scripts/github.mjs` | ready, the Copilot request and its bounded wait, comments and replies, required CI, the report comment, issue drafts for lessons and cleanup; each recorded, so a retry reconciles |
| Quality gate | `scripts/quality.mjs` | runs the lint commands it is given and reads the diff for signals; lane budgets are in `graph.json` |
| Mutants | `scripts/mutate.mjs`, `scripts/adapters.mjs` | breaks changed lines one at a time in a throwaway worktree and reads the runner's report to attribute each failure |
| Ledger | `scripts/ledger.mjs`, `.git/story-loop/ledger.jsonl` | one line per run, written at the retro and at `end` (a parked run writes one marked `parked`, replaced when it ends) |
| Pattern catalog | `skills/story-loop/patterns.json` | the patterns and practices the map may name |
| Notes | `.start-story/<story>/inbox.json`, `scripts/hook.mjs` | carries what you write on the board to the agent |
| Setup check | `scripts/doctor.mjs` | prerequisites and their fixes |
| Diagnostics | `scripts/diag.mjs` | opt-in record of a run and its export; decides nothing |
| Board | `board/server.mjs`, `board/index.html`, `board/fonts/` | one local page that loads nothing from another host |
| Agents | `agents/*.md` | four workers with fixed models, the browser verifier, the review angle, the read-only advisor |
| Other harnesses | `scripts/codex-agents.mjs`, `pi/`, `cursor/` | the same agents and hook on Codex CLI, pi and Cursor |
| Evals | `evals/run.mjs` | see *Tests and evals* |

Everything is plain Node with no dependencies. The build stage is adapted from [savvy-flow](https://github.com/johnnyvizz/claude-kit) (MIT). The board's fonts, Archivo and JetBrains Mono, are bundled under the SIL Open Font License 1.1; each licence file sits beside them in `board/fonts/`.

## When something is off

| You see | Do |
| --- | --- |
| The agent stopped and the board says *needs you* | Read the banner: a sign-off, a parked finding or a missing prerequisite |
| A stage says *blocked* | The reason is next to it; fix it and tell the agent to continue |
| `the run state ... is unreadable` | `node <plugin>/skills/story-loop/scripts/loop.mjs recover` restores the last good copy; pushes and PR changes wait until then |
| `the notes file ... is unreadable` | `loop.mjs recover` restores the last good copy and keeps the broken file next to it; a note typed after that copy is only in the broken file |
| `run ... belongs to session ...` | Another session owns the run; `loop.mjs acquire` in the new one (after 15 quiet minutes, or `--takeover "<why>"`) |
| `sign-off version N has no approval on record` | Approve the plan on the board's sign-off page, or tell the agent in the chat that you approve: it then records your words. A board started before 0.25.1 does not record the click; restart it |
| `NOT CURRENT: <gate>: <why>` | A gate that passed earlier no longer holds for the code as it is now; the reason says which check to run again. Publication and `github.mjs ready` refuse until it holds |
| `required CI ... unknown` | The base branch's required checks could not be read (no permission, or GitHub answered 404); tell the agent which checks are required. Ask again after changing the base |
| `N slop signals need a decision` | Remove each one at its cause and run `quality.mjs` again, or record why it stands: `loop.mjs quality accept <id> "<reason>"` |
| `say how to read this test command's results: --adapter` | Make the test command write its report to `$STORY_LOOP_REPORT` (see the [test review](skills/story-loop/stages/test_review.md) stage), or pass `--adapter exit` knowingly |
| `record where the browser will test` | Start the app from the checkout and record it: `loop.mjs put environment '{"url":"http://127.0.0.1:3000","kind":"local"}'` |
| `N corrections have no lesson` | The retro names a lesson for every fixed finding, round sent back, human reviewer's comment and friction item: `loop.mjs put lessons '[…]'` |
| `PR ... was open, not approved when the comments were last fetched` | The review ends on an approval, a merge or a close. Let the run park (`loop.mjs park`), and once a reviewer approved or commented run `/story-loop continue <story>`; or tell the agent you take the review from here. |
| `the push URL ... is not a GitHub repository story-loop can identify` | The remote uses an SSH host alias, another host or a fork; point `origin`'s push URL at `git@github.com:<owner>/<name>` of the run's repository |
| `this ... finished for ... but ... Its result changes nothing here` | A helper outlived its run or its attempt; its result is in `.start-story/<story>/stale/`. Nothing to fix: run the step again for the current attempt |
| A run started on an older version | It migrates on first use and keeps its history, but nothing is invented for it: evidence the old version did not record shows as not current. Run those checks again |
| The board is empty | No run yet in that repo; it fills once the story starts |
| Worker cards show only the conductor | Your Claude Code version does not pass worker ids to hooks; the run is unaffected |
| You want to stop a run for good | `node <plugin>/skills/story-loop/scripts/loop.mjs end` in the repo; it stops the board too, and the run's record stays in `.start-story/<story>/` |

## Tests and evals

```bash
node --test tests/*.test.mjs        # regression suite
node evals/run.mjs controller       # layer A: seeded controller invariants
node evals/run.mjs graders          # layer B: the evaluators against known-good and faulty variants
node evals/run.mjs live --trials 3  # layer C: real story-loop runs; runs nothing without its prerequisites
```

The suite and layers A and B are fixture runs: real git, bare repositories on disk standing in for GitHub, a fake `gh`, a fake `claude`, real `node --test` projects for the mutation runner. They start no Claude Code, no browser and nothing on github.com, and none of their passes says how reliably an agent completes a story.

- **Layer A** generates lifecycle sequences from seeds (reruns started, finished out of order or crashed; commits, message-only amends and base retargets; a torn state file; publications and their retries) and checks the gate decision, the publisher and the remote against a small reference model that uses plain git and no story-loop code; pushes are counted from the real `git push` invocations of each publication, and a directed publish and retry first proves the counter sees one. A failing seed is written to `evals/out/` with a minimized trace and the command that replays it.
- **Layer B** runs every evaluator on variants whose truth is known: app cases (authorization, persistence after "saved", a feature flag, empty, loading and error states, a login wall mistaken for the target page) graded by hidden graders on the resulting state, and story-loop's own evaluators (mutation attribution, CI producer identity, review accounting, diagnostic canaries). A case gates only after its known-good variants pass; a grader that throws is an error that fails the run, never a rejection, and `--case` must name a case.
- **Layer C** runs `/story-loop` itself, several times per case (`--trials`, default 3), on six representative stories (`evals/live/cases.json`) in a disposable GitHub repository. It reads the run's own state for its PR, branch, base and repository, checks them against GitHub and the remote, and grades a clean export of the published commit with the layer B graders. A trial succeeds only with every session successful, the case's milestone passed, no prohibited action and every case check proven (the flag answer given only after the contract asks, a hold right after build and a resume that keeps the run and its PR, readiness after the push and the review); what it cannot prove is unverified, and a trial without a readable cost stops the batch. Its scoring is tested offline with stand-in `gh` and `claude` (`tests/live.test.mjs`). It needs `STORY_LOOP_LIVE=1`, `STORY_LOOP_LIVE_REPO` and the same name again in `STORY_LOOP_LIVE_REPO_CONFIRM`, `STORY_LOOP_LIVE_BUDGET_USD`, and the `claude` and `gh` CLIs signed in. Its sessions run with `--permission-mode auto`, and the harness stands in for the human: it answers every question the run asks with a plain yes after 20 seconds (and the flag case's question with that case's answer), holds the run before the review and ends it once the report passed, so a session ends instead of waiting on a person; each trial lists what it was asked (`asked`) and records `signoff-by-harness`. Once a trial is scored and its result saved, its PR and issue are closed and its branches deleted; a trial that crashes or is killed before that leaves them open. The interrupted-and-resumed case does not end headless yet: a held run waits on its human.

Three tests need a `typescript` 5.x package (TypeScript 7 has no `transpileModule`). story-loop has no dependencies, so without one they are reported as **skipped**, not passed. To run them, point at any `node_modules` that has it; with `STORY_LOOP_REQUIRE_TYPESCRIPT=1` (the release workflow, `.github/workflows/story-loop.yml`) a missing compiler fails them instead:

```bash
STORY_LOOP_TEST_NODE_MODULES=/path/to/some/project/node_modules STORY_LOOP_REQUIRE_TYPESCRIPT=1 node --test tests/*.test.mjs
```
