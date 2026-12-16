# Setup: onboarding the human through the check

Read this when `doctor.mjs` (SKILL.md, *Setup*) shows a blocker, a warning or
the points no script can see.

It prints `✔` done, `✘` blocker, `!` warning, each with what it is for and
the fix, then four points no script can see. Onboard the human through it:

1. **Blockers, one at a time, top first.** Say what is missing, what it is for
   and the exact fix. Run a fix yourself only when it changes nothing outside
   this repo and needs no secret (a `.git/info/exclude` line); the human runs
   installs, logins and anything asking for a token or password — give them
   the command in its own block and wait. Run the check again after each.
2. **The four points to confirm.** Check what you can in the session: the
   browser with the preflight from `stages/verify.md`, and that the Agent tool lists the
   `story-loop:worker-*` agents and `story-loop:advisor-fable`, and this session runs on Opus. Ask the human the rest in one question: is a test
   user signed in (or saved) in that browser for any non-local site, is
   Copilot review enabled on the repo, does the app boot in the test
   environment.
3. **Warnings** are named once with when they matter; they do not stop a run.

The board shows the same check as a checklist while no run is active: open
items first with their fix, a progress bar, a "Check again" button, and
tick boxes for the four points. Point the human at it.

Never ask the human to paste a password or token into the chat, and never
print one: credentials go into their own files, CLIs and browser by their hand.
