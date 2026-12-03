# 8 · copilot_review

```bash
GH ready                  # the PR leaves draft at the published commit, recorded
GH copilot-request        # asks Copilot to review the published commit, records it
```

`GH ready` first: required CI that skips drafts (this repo's CircleCI suite)
starts on the published commit while Copilot reviews, so it is green or red by
the report stage. Before it calls GitHub at all it checks the run itself: the
publication must be the push stage's (never the contract's draft push), HEAD
must be the published commit, and every gate must hold for it — otherwise it
refuses and nothing on GitHub changes. It acts only when the PR head is the
published commit, once per commit, and leaves a PR a human already marked
ready as it is. Every later
publish (a fix after Copilot or a reviewer) keeps it ready; you never set a PR
back to draft and never merge.

Then `LOOP wait copilot_review copilot "requested at <sha>"`.

Wait without burning turns: when the host watches the PR and wakes you on a
review, rely on that and end the turn. Otherwise run `GH copilot-wait` in the
background and end the turn; it polls every page of reviews for a submitted
Copilot review of exactly the published commit, retries rate limits and
provider errors with backoff, stops on auth or malformed answers, and exits 3
after 15 minutes (`--minutes` to change; Copilot usually answers within ten). On your next turn run it again: it
resumes from the recorded request.

- Exit 0 → `LOOP start copilot_review`, `LOOP pass copilot_review "<n comments>"`
  (the script checks the recorded review is of the published commit).
- Exit 3 → `LOOP skip copilot_review "<what it printed>"`: Copilot did not answer
  in 15 minutes, or answered that it could not review; the report says so. No stop.
- Exit 4 → the wait belonged to an earlier attempt, an earlier request or
  another run; its result was kept under `stale/` and changed nothing. Look
  at `LOOP status` and carry on from the stage it shows.
- Any other error → `LOOP block copilot_review "<the error>"`; an outage is
  never a review.

`--minutes` and `--interval` take positive numbers only. A review counts when
it comes from Copilot's own bot account, not from any login with "copilot" in
its name.
