# Diagnostics: a recorded run

Off unless switched on. When the human wants to study a run afterwards:

```bash
LOOP init SC-12345 --diagnostics     # record from the first moment
LOOP diagnostics on                  # or switch it on for a run that is already going (what came before is marked missing)
LOOP diagnostics status              # on or off, how many events, where the stream is
LOOP diagnostics mark <kind> "<what>" # something no script can see, e.g. mark capability "human: Copilot review is enabled"
LOOP diagnostics off                 # stop recording; what was recorded is kept
LOOP diagnostics export [--run <run id>] [--screenshots] [--out <dir>]
```

Recording changes nothing about the run: the same gates, the same refusals,
whether or not a record could be written. It records transitions and why a
gate refused, tool calls with their outcome and duration, helper runs (git,
gh, tests, mutants), reviews, publishing, CI and notes, with secrets redacted
before they are written. Everything stays in
`.start-story/<story>/diagnostics/<run id>/`; nothing is uploaded or posted.

`export` builds one folder with `summary.md`, `manifest.json`, `events.jsonl`,
the run state and the run's files. It works for the active run, after
`LOOP end`, and after another story has started (`--run <id>`; the ids are the
folder names under `.start-story/<story>/diagnostics/`). Screenshots are left
out unless the human asks for `--screenshots`. Tell the human where the folder
is; do not attach it to the PR or send it anywhere yourself.

Sanitizing happens at three boundaries, best-effort each time: command output
(lint, test, verification runs) is redacted whole before it is cut short and
stored; every record is scrubbed before it is written; and the export decodes
JSON artifacts and the run state, sanitizes them field by field (secret-named
fields lose their value, strings are redacted, JSON inside a string is decoded
and sanitized too) and writes valid JSON again. A JSON artifact that does not
parse is left out with the reason. "Redacted" in the manifest means the
sanitizer changed something, not that no secret can remain: review the bundle
before sharing it.

During setup of a recorded run, mark what you confirmed by hand
(`LOOP diagnostics mark capability "…"`): the browser preflight result, the
human's answers about the test user, Copilot and the test environment.
