# 9 · fix_comments

`GH comments` prints the recorded review's top-level comments, every page,
one JSON object per line (replies are left out), and records their ids: that
list is what this stage has to account for. Run it even when you expect none;
an empty list is recorded too. Triage each with the table in `stages/triage.md` and
append one finding per comment with `"source":"copilot"` and
`"comment":<the comment's id>`; the script refuses to pass while a fetched
comment has no finding. Read the review body too
(`gh api repos/<owner>/<repo>/pulls/<pr>/reviews/<id>`, with the run's
repository spelled out).

- Any code change, however small → `LOOP back fix_comments build "<what>"`.
  Tests, mutants, the browser checks and both reviews then run on the new
  code; their old evidence is stale and the script will not pass
  fix_comments or report on it.
- Reply on every thread in one or two sentences — what was changed, or why
  not — with one map for all of them, after the fixes are pushed:

  ```bash
  GH reply --map <file>   # {"<comment id>": {"disposition": "fixed|rejected|deferred", "message": "…", "commit": "<sha, for fixed>"}}
  ```

  It checks the whole map before posting anything (a known disposition, a
  message, a fix's commit already in the published head), marks each reply as
  the agent's, posts each reply once even when run again, and resolves only
  the `fixed` threads: a rejected or deferred one stays open for the reviewer.
  `rejected` and `parked` findings answer as `rejected` and `deferred`.
  Copilot does not read replies; they are for the human reviewer. Never post
  or resolve a thread with a raw `gh api` call.

When every Copilot finding is `rejected` or `parked` with a note (nothing to
change), or there are none → `LOOP pass fix_comments "<n rejected · n parked>"`.
This stage is never skipped: with no comments it passes as it is.
