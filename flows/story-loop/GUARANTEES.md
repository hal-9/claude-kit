# story-loop: what it guarantees, and where each guarantee ends

The [README](README.md) has the short table. This is the long form: for each promise, how it is enforced and where it stops.

Three limits apply to everything below:

- **Hooks read command text.** They stop accidents and the plain spelling of a command. A deliberately disguised command (`sh -c "$(…)"`) or a write through another tool can get past them.
- **Some plain commands are not refused.** A `git reset --hard` or a checkout of another branch goes through; the gates notice the changed code afterwards.
- **The guards have a scope.** They hold for the session that owns the run and for any session on the story branch in that checkout. A session on another branch or in another worktree works as if no run existed, and an ended run guards nothing.

The firm boundary is on GitHub: branch protection and required reviews on the base branch.

## Publishing

- **Only the story branch is published.** A hook refuses a raw `git push`. `publish.mjs` pushes `<checked commit>:refs/heads/<branch>`, with no force and no tags, to a remote with exactly one push URL, and reads it back.
  *Ends at:* the disguised command above.
- **Only to the run's repository, never to the base or default branch.** Before the first write the push URL is parsed whole as `owner/name` and compared with the run's repository. The story branch is compared with the recorded base and with the default branch the remote reports.
  *Ends at:* only github.com URLs are recognised. An SSH host alias, a GitHub Enterprise host or a fork is refused, not supported.
- **Never merged, and out of draft only through the guarded step.** The hook refuses `gh pr merge`, `gh pr ready` and their GraphQL and REST spellings. `github.mjs ready` decides from local state before it calls GitHub: the publication is the push stage's, HEAD equals it, and every gate holds.
  *Ends at:* the disguised command above.
- **GitHub steps act on this PR only.** Every `gh` call names the run's repository, and the PR's branch, base and head are checked against the run before CI is read and before the report is posted.
  *Ends at:* PRs from forks are refused, not supported.

## Evidence

- **A stage looks done only when it is.** Every pass is checked against its evidence (`passProblem` in `loop.mjs`): browser checks against the approved matrix, screenshots as complete image files in the evidence folder. The report stage checks everything again.
  *Ends at:* the agent writes the evidence files. The checks catch what is missing, stale or not a real image, not a deliberate forgery, and not whether a screenshot shows what it claims.
- **One decision per gate, asked everywhere.** `gateProblem` decides whether a gate holds for the code as it is now: its result exists and reads as what it claims, it was made for the current code tree, merge base, lane, check list, environment and review request, no newer run of it is going, failed or was interrupted, and every waiver is recorded. Stage passes, the publisher, `github.mjs ready`, the report, `loop.mjs status` and the board all ask it.
  *Ends at:* a stage stays `passed` in the history; whether it still holds is this decision.
- **An earlier pass does not hide a failed or running rerun.** Each helper run claims what it covers (quality: the diff; mutants: each file) under a number that only grows, and the newest claim decides.
  *Ends at:* a rerun counts only when it is recorded. `--explore` runs change nothing, by design.
- **A changed base is decided again.** Quality, mutants, the review request and the walkthrough record the merge base of their diff. `loop.mjs put base` lists what no longer holds, and helpers refuse a `--base` other than the run's.
  *Ends at:* a base tip that moves without changing the merge base changes nothing.
- **Old evidence never passes new code.** Browser results carry a request id made before the browser ran, and a review is recorded under a request made before the reviewer ran. A later code change makes both stale, and the publisher refuses to push it. A commit that changes only tests keeps the browser passes but not the review: the new tests get a delta review. A browser check with a human-approved `watch` list of path globs (recorded in `checks` at sign-off) may also carry across an app-code delta when zero changed app files match its globs; checks without `watch` always rerun on any app-code change.
  *Ends at:* the same tree under another commit counts as the same code. Code changed while the browser ran and put back before the pass is not seen. An old review answer that was never recorded could be handed in under a new request.
- **Work that finishes late changes nothing.** Mutants, the Copilot wait, CI, comments, the report and the publisher note the run and attempt they started in; mutants also note the lane, and the CI wait the published commit it watches. A result for another one is kept under `stale/` and ignored.
  *Ends at:* a push or a comment that already reached GitHub stays there and has to be reconciled by hand.
- **A browser pass means the reviewed code.** The environment is recorded before the browser runs: a local server started from the checkout, or a deployment that reports the commit it serves (refused when that is another commit).
  *Ends at:* a local server is the agent's word that it runs this checkout. A deployment nothing ties to the code passes only on your word, and the board and the report then say the checks did not run against the reviewed code.

## Tests and the quality gate

- **A killed mutant means a test caught it.** The scope is the diff, not the files the agent names. A kill needs a mutant that parses and a failure the test runner's own report attributes to it, seen again in a second run (of the failed test alone when the runner can select it, otherwise of the whole command): the same test, failing the same way, in the same file. On structured adapters that support it (RSpec, Jest, Vitest, Bun), the first mutant run stops at the first failing test (`--fail-fast` / `--bail`) while surviving mutants still run the full suite and baselines never fail fast. Kills carry across trees only when every changed file between the prior tree and `HEAD` belongs strictly to a disjoint runtime (e.g. a pure JS/CSS edit carrying non-Capybara Ruby RSpec kills, or a pure Ruby edit carrying Jest/Vitest/Bun/Node JS kills) under the exact same merge base, lane, command, adapter and runtime; Capybara/system specs and `--adapter exit` never carry across trees. A narrowed rerun that cannot name the file is ambiguous, not a kill. An outage, a failed hook on clean code, a file that no longer loads or a run that selected no tests is never a kill. Survivors, timeouts and mutants not run each need a recorded reason; a file-level unmutatable waiver carries forward to later attempts only while that file's `HEAD` git blob SHA is unchanged.
  *Ends at:* reports are read for node:test, Jest, Vitest, RSpec and Bun (JUnit); anything else runs only with an explicit `--adapter exit`, which rechecks each failure against clean code. Mutants are textual and capped per call (or per entry in `--plan`, which shares disposable worktrees and deduplicates identical baselines per slot): the lane sets the cap, `--max` changes it, the cap is spread over the changed lines, and mutants left out need a recorded reason. Templates and styles are named, not mutated. TypeScript mutants are checked to parse only with the project's own `typescript` 5.x.
- **Mutation runs share the machine.** Every mutate call in every checkout of the repository draws from one budget of slots (`STORY_LOOP_MUTATION_CAPACITY`, default 4).
  *Ends at:* the budget counts slots, not CPU. A test command that forks its own workers needs `--weight` or a single-worker flag.
- **Signals are decided, not ignored.** `quality.mjs` reads the lines this change added and what it took out of the tests, for the code tree it ran on. Lint must exit 0, and each signal is removed at its cause or accepted with a recorded reason. New comments that link no URL and new markdown files are signals too.
  *Ends at:* signals are textual patterns. They catch a linter switched off, a skipped or weakened test, an excusing comment and an oversized diff, not a bad design. The `lane` signal goes by path names. The lint command is the agent's choice.

## Reviews, comments and CI

- **No second-review finding is lost.** Reviewers and angles answer in one JSON schema (`story-loop.review/1`). `loop.mjs review` refuses a malformed answer, and the stage holds until the independent reviewer answered under its own name, every requested angle completed or said it does not apply (an angle agent's answer counts only recorded as `angle-<name>`), and every finding is triaged or marked a duplicate. Neither answer stands in for the other, and the loop's own "does not apply" never stands in for the reviewer. The loop itself answers "does not apply" for an angle whose own prompt limits it to paths the diff does not touch, and on a test-only delta for non-`standards` repo angles whose path limit does not target tests (the independent reviewer and `standards` still review the new tests); it also rejects a minor finding that points at a file, a line or a quoted rule that is not there. Both are recorded with the reason like any other answer or verdict, and a finding that claims to be a blocker or major is never settled that way.
  *Ends at:* this proves completeness, not that a finding is right. An angle's path limit is read from one spelled sentence in its prompt; another wording is not read, and the angle then runs. An angle whose findings were rarely fixed in this repository — or, on a delta round only, a repo angle with zero fixed findings across the last several runs — runs on a smaller model, which may miss what the larger one would find (full reviews keep the larger model unless on probation). A reviewer that answers in prose (Codex) counts only with a structured transcription, which is the conductor's reading of it.
- **No reviewer comment is lost.** One review stage takes every reviewer alike. `github.mjs comments` fetches Copilot's review of the published commit and `github.mjs human-comments` every top-level thread, review body and Conversation comment a person wrote. The review passes only when each has a settled finding, Copilot answered or its silence is recorded, and the last fetch saw the PR approved, merged or closed.
  *Ends at:* replies inside a thread are not fetched, and a comment written after that fetch is not seen. A comment from someone without write access is fetched, marked `outside` and triaged like any other. Copilot is asked again after a fix until a review of it has no comments, three times at most; after that its last review stands.
- **A parked run is only put away.** `loop.mjs park` is refused unless the review is waiting on its reviewers; it archives the run with a ledger line marked parked (the retro's line replaces it), and `loop.mjs continue` restores it as it was.
  *Ends at:* the board's count of what came in since is read from the PR every five minutes and is a hint, not the review's fetch.
- **Green CI means the required checks.** Check runs and statuses are read for exactly the published commit and compared with what the base branch requires. A requirement keeps the GitHub App its policy names: a check of the same name from another producer never stands in for it. A required check that has not started counts as pending, and a policy that cannot be read is `unknown`, never "nothing required".
  *Ends at:* when the policy cannot be read, the list of required checks is your word. Where GitHub says the repository's plan has no rulesets, that message is taken as its answer that no ruleset requires a check. Merge-queue and merge-commit runs are not read. GitHub's branch protection stays the merge boundary.
- **Every correction leaves a lesson.** The retro is refused while a fixed finding, a round sent back, a human reviewer's comment or a recorded friction item is named by no lesson.
  *Ends at:* whether the lesson is the right one, and whether its check ever gets built, is not checked. Which friction is worth recording is the conductor's judgement; only the counts are automatic. The ledger shows when a pattern comes back.
- **What is left for later is written down.** The report is refused while a feature flag the change ships behind, an accepted workaround comment or a finding rejected as a pre-existing defect has no cleanup entry.
  *Ends at:* an entry may say that no issue is needed, issues are filed only on your yes, and nothing checks that the cleanup ever happens.

## State and sessions

- **No lost or crossed state.** One lock around every write. State and notes are replaced atomically, and the last good copy is kept (`loop.mjs recover`).
  *Ends at:* local processes only. It is not a database.
- **One conductor at a time.** The owning session holds a lease that every hook call renews, its workers' included. Another session takes over after 15 quiet minutes, or at once on your word.
  *Ends at:* one tool call longer than 15 minutes with nothing else running lets the lease expire. After a takeover the old session's file edits are refused, but not a shell command of its that changes files.
- **Notes survive a change of session.** A note handed to a session that never finished it goes to the next owner under the same id, and `loop.mjs inbox` lists what is not done.
  *Ends at:* "handed over" means a hook put the note into the session's context. Whether the agent acted on it is its `note done` record.
- **Steering is enforced by the loop.** A pause, or a hold before a stage, refuses `loop.mjs start` and `skip` for that stage until you resume or withdraw it; the stage in progress still finishes and may pass. Each directive keeps its own log (queued, in effect, released, withdrawn or rejected, with times), asking for the same one twice returns it, and one the run cannot honour (a stage already running or done, a finished run) is rejected with the reason.
  *Ends at:* the safe point is a stage boundary. A long stage is not interrupted, and work inside a stage (a worker, a background helper) runs to its end.
- **The board shows what the gate decided.** It asks the same function the gates use, row by row.
  *Ends at:* the page is checked by hand in a browser, not by an automated UI test.

## What rests on instructions or on your word

- **The build opens only after you approved this version of the plan.** The contract passes only when the current version of the sign-off page was put to you, its branch, base and lane are the run's, and your yes to that version is on record. Your click on the board is recorded by the board itself, for the version the page showed: an answer to an earlier version does not count, and a Request changes cannot be overruled from the chat.
  *Ends at:* an approval you gave in the chat is recorded by the agent in your words (`loop.mjs signoff --approved "human: …"`). That record is the agent's, not proof, and the report says which of the two it was.
- **The second review is never skipped, and the browser check only on your word.** `loop.mjs skip` refuses the second review outright. Skipping the browser check or the review needs a reason that starts with `human:`.
  *Ends at:* a `human:` reason is the agent's record of what you said, not proof. A Copilot that does not answer is recorded and does not hold the review; the report says so.
- **The PR description is not rewritten to match what was built.**
  *Ends at:* this is an instruction to the agent, not a check.
- **Explanations on the board change nothing.** They run as `claude -p` with read-only tools (`Read`, `Grep`, `Glob`), two at a time, stopped after 3 minutes.
  *Ends at:* the hooks and settings of your Claude Code still apply to it.
- **Diagnostics do not leak what they record.** Command output is redacted before it is cut and stored, and the export sanitizes JSON field by field.
  *Ends at:* redaction catches the common shapes of secrets, not every one. Review a bundle before sharing it.
