# 7 · push

`LOOP story` first: it reads the story again. A story edited after the
sign-off (a new requirement, a changed acceptance line) means this code may do
the wrong thing well; the push does not pass until it was read in this attempt
and is unchanged, or the human said the plan still holds (the command prints
the `critical:` wait and `LOOP story --accept "human: …"`).

`PUBLISH`. It refuses a dirty checkout, the wrong branch, a push URL that is
not the run's repository, a story branch that is the base or the default
branch, a remote with
several push URLs or a mirror setting, a remote that changed since the first
publish, any new commit that is unsigned or badly signed where the repo signs,
and — in this stage — any gate that does not hold for the commit: evidence for
other code or another base, a failed or still-running rerun of a check, a
missing or changed artifact, a required verification check that has not run
on this code (then nothing is pushed: run what failed again, or `LOOP back push build`).
`LOOP status` lists the same decision as `NOT CURRENT: <gate>: <why>`; the
board shows it on the stage.
It pushes exactly `<HEAD>:refs/heads/<branch>` without tags to the remote's
push URL and reads that same URL back. If the
remote moved (someone else pushed), it records a mismatch and stops: tell the
human, never force. Run it again after a lost connection; it confirms a push
that already landed instead of repeating it. `LOOP pass push "<sha>"`.
