# Notes from the board: what each one asks for

Read this once before handling a note (SKILL.md, *Notes from the board*).
Record each when handled: `LOOP note done <id> "<what you did>"`.

| The note says | Do |
| --- | --- |
| `answer to your question`, `human: yes` | Do what the question asked, recording the human's word where a command takes one (`LOOP quality accept size "human: yes, accept 1058 lines"`), then carry on with the stage |
| `answer to your question`, `human: no — <text>` | The text is what to do instead: follow it like any note below (a change request, a question, a contract change). Never treat a no as a yes with conditions |
| A finding's verdict is wrong (`this is wrong` / `fix it after all` on a finding) | Update that finding with `LOOP finding <id> <verdict> "<note>"`; if it now needs a fix, treat it as a change request |
| `agree` on a finding | The human accepts your call: keep the verdict, add `human: agreed` to its note (`LOOP finding <id> <verdict> "<note> · human: agreed"`) |
| An explanation was wrong, or a question | Check the code. If the code is right, answer in the `note done` result. If the note uncovers a defect, treat it as a change request |
| A change request ("do this differently") | Add a finding with `"source":"human"`, `"severity":"major"`, `"verdict":"fix_requested"`, then `LOOP back <current stage> build "human: <the request>"`. During build, add it as a task instead. The stages after build run again, both reviews included |
| It contradicts the PR description | Do not build it yet. `LOOP wait <current stage> human "critical: note <id> changes the contract: <what differs>"` and ask whether the description changes; the human edits or approves the edit |

Finish the tool call you are in before acting on a note; do not drop work in
progress half-written.

**Steering.** The human can pause the run, or hold it before a stage, from the
board (in chat: `LOOP steer pause | hold <stage> | resume | withdraw <id>`, run
on their word). The loop enforces it, not you: `LOOP start` (or `skip`) of a held
stage is refused, and that refusal is the safe point. Finish and pass the stage
you are on as usual, then do exactly what the refusal says: `LOOP wait <stage>
human "paused from the board (<ids>)"`, `LOOP await-human` in the background,
and end your turn. Never work around a hold (no other stage, no `back`, no
skip). Resume arrives as a `steering` note: go on where you stopped and record
it done. `LOOP status` lists every active directive on a `STEERING:` line.

