# Contract stage for a task in the human's words

The run was started with words, not a ticket (`LOOP init "<the task>"`, story
id `task-…`). There is no Shortcut story and no issue: the words are the
story. You run the same four steps as `stages/contract-github.md`: draft,
grill, sign-off, execute. The result is the same contract: a draft PR whose
description is the plan, in the same seven sections. Read that file for the
steps; this one names only what differs.

**First: is this a change to this repository?** The loop delivers one thing: a
reviewed, verified change on a pull request. Decide from the words before
drafting:

- a feature, a fix or a chore in this repository's code: go on;
- research, a plan or a decision record the human wants kept in this
  repository (an ADR, a design note, a runbook): that file is the change. Go
  on in the `light` lane: each Test Step names what a reader finds in the
  document, the sign-off says there is no user journey (the human agrees to
  that there, `stages/contract.md`), and the quality gate's `new-doc` signal
  is accepted naming the contract line that asks for the file;
- a question, or research, a plan or a bug to reproduce whose result is not
  kept in the repository (the result is an answer, not a diff): do not run it through the loop. Say so, answer it
  outside the run and end the run (`LOOP end`). Building a throwaway
  diff so the gates have something to check is the wrong result;
- more than one change ("and also…"): one run carries one. Name the split and
  ask which part this run is.

When you cannot tell which it is, that is the first grill question.

## What differs from an issue

- **Draft.** `LOOP json source` prints the words. Search for work already
  under way before drafting a second PR for it:
  `gh pr list --repo <repo> --search "<two or three of its words>" --state open --json number,title,url,headRefName`.
  Write the seven sections to `.start-story/<story>.md`; *Related Links* is
  "none (a task given in the chat)", and *Why* is the human's words, quoted.
- **Grill harder on what a ticket would have carried.** Words typed in a chat
  rarely name who acts, what counts as done, or where the task ends. Each
  missing one is a blocking question, one at a time, each with your
  recommended answer: the actor, the Test Steps, what is out.
- **Lane and risk.** Proposed the same way. A task nobody wrote down beforehand
  has had no second reader: do not propose `light` for anything you would
  hesitate to ship unreviewed.
- **A second run beside this one** starts from the same words, never from the
  `task-…` id: `LOOP worktree "<the words>"`, then `/story-loop <the words>`
  in the new folder.
- **Sign-off.** `LOOP story` records the words as the text the plan is signed
  on; they cannot change later, so the push's story check always finds them
  the same. A change of mind arrives as a note from the board
  (`stages/notes.md`).
- **Execute.** Branch `feat/<short-slug>` (`fix/` or `chore/` when that is what
  it is). PR title `feat(area): <outcome>`, area from the paths it touches,
  with no issue number and no closing word. Leave `story_url` unset and skip
  `gh issue edit`. Title: the outcome in one line, not the words as typed.
