# 6 · verify

One check per Test Step × the dimensions that can change its outcome (variant,
site and locale, viewport, user type, flag on and off) — the matrix the human
agreed at sign-off.

**This stage is not skipped for want of a browser.** The only skip is a change
with no user-facing journey, agreed by the human at sign-off:
`LOOP skip verify "human: <their reason>"`. Changed file names alone are not
that reason; a backend change can break a page.

## Where the browser tests

A browser check says something about this code only if the page it opens is
served from this code. Verify runs before the push stage, so a shared staging
or preview environment usually still serves older code. Record where the
browser will test, and what ties that place to the commit under review, before
starting the stage:

```bash
# Supported path: a server you started from this checkout, on a local address
# (in a worktree from `LOOP worktree`, start it on the app port in .start-story/ports.json)
LOOP put environment '{"url":"http://127.0.0.1:3000","kind":"local","server":"bin/dev, started from this checkout at <time>"}'
# A deployment that reports the commit it serves (read it from the deployment itself: a version endpoint, a deploy status)
LOOP put environment '{"url":"https://pr-12.preview.example","kind":"remote","revision":"<that commit>"}'
# A deployment nothing ties to this code: only on the human's word, and never reported as exact
LOOP put environment '{"url":"https://staging.example","kind":"remote","unlinked":"human: <their reason>"}'
```

- **local** — the address must be local (`localhost`, `127.0.0.1`, `*.localhost`,
  `*.test`). You vouch that the server runs this checkout: start it yourself
  from the repo root after the last commit, and restart it after any later
  commit. The request records the checkout's commit and tree with it.
- **remote with `revision`** — `LOOP start verify` refuses when that revision
  is not the commit under review: the browser would test other code. Do not
  push, re-order stages or widen push permissions to make a preview deploy;
  if the story needs a deployed environment before the push stage, say so to
  the human and wait.
- **remote, `unlinked`** — allowed only with a `human:` reason. The stage is
  stamped `unlinked`, `LOOP status` and the board say so, and the report must
  say the browser checks were not run against the reviewed code.

Changing the environment needs `LOOP start verify` again.

**A recipe the repo already wrote.** When the repo root has a `.devloops` file
(the dev-loops config) with a `uiReview` block, use it instead of working the
boot out again: `run.command` starts the local server (and `run.migrate` its
status and apply commands, never one its `destructivePattern` matches without
asking the human), `run.readyUrl` says when it is up, `login` holds the
selectors and the documented local-dev login, `interstitials` the banners to
dismiss first. Give the verifier `serverLogPath` and `serverLogExceptionPattern`:
after each check it reads the log lines written since the check began, and a
match fails the check, even when the page looked fine. A swallowed server
error behind a success message is exactly what a screenshot misses. The
recipe's login values are for a local server only; on a remote site the rule
below on test users still holds.

## Start it first

`LOOP start verify` before the verifier runs, on a clean checkout with the
environment recorded. It prints a
request id that stands for this attempt, this check list, this environment and this exact code;
the verifier writes it into its results, and results carrying another id — an
earlier attempt, an earlier run of the same story, a slow verifier that
finishes late — never count. Results already there under another id are moved
to `attempts/`. Commit nothing while the browser runs: a commit or an
uncommitted change means `LOOP start verify` again and a fresh verifier.
`LOOP status` shows the id of the running request.

## Browser preflight

Two browsers are supported; either is fine, the human's choice wins.

| Browser | Tools | Working when |
| --- | --- | --- |
| Chrome | `mcp__claude-in-chrome__*` (the Claude in Chrome extension) | listing its tabs succeeds |
| BrowserOS neo | `mcp__browseros-neo__*` (the BrowserOS app must be running) | listing or opening a tab succeeds |

1. Try the chosen one with one harmless call (load its tools with ToolSearch
   first when they are deferred). A sign-in page or a blocked site is not a
   failure; a refused connection or missing tools is.
2. If it fails, try the other and tell the human which one you are using.
3. If neither works, do not continue and do not fall back silently. Ask, with
   the exact step for each:
   - **Chrome:** open Chrome, check the Claude extension is installed and
     signed in, and that this session is connected to it;
   - **BrowserOS neo:** start the BrowserOS app (its MCP server refuses
     connections while the app is closed).
   Then `LOOP wait verify human "critical: no browser reachable: start BrowserOS or connect Chrome"`
   and end the turn. On their reply, run the preflight again.
4. Playwright is used only when the human asks for it.

Record the one that works: `LOOP put browser chrome|browseros|playwright`.

**Before every `LOOP start verify`, in this session:** open the environment URL
in that browser and confirm it is signed in (it did not land on a login page),
and run the data set-up commands from the contract. When any check plays media
or loads signed external assets (e.g. CloudFront streams), confirm one signed
asset URL succeeds in preflight too — and pick the shortest eligible media
asset (e.g. ≤ 30 s) that satisfies the Test Step so playback checks do not burn
5+ minutes per round waiting on a long video. A login wall or broken media preflight found here is
fixed here, never handed to the verifier.

## The checks

**The verifier has not seen the implementation**: no diff, no plan, no worker
reports. Write its brief to `.start-story/<story>/verifier-brief.md`:

- the base URL and the goals, verbatim, with their numbers;
- the checks: goal number + case label;
- how to set up data and flags; each check sets up its own state;
- the feature map, when there is one (`.start-story/feature-map.md`): the
  app's features as a user names them, with the route, the user type, the
  flags and the test-data set-up for each. It gives you and the verifier one
  vocabulary and saves it finding the same page again in every run. What the
  verifier had to discover that the map did not say goes into the map at the
  retro;
- the browser tools to use (the ones the preflight recorded);
- the request id and the environment URL `LOOP start verify` printed;
- the rules below and the output contract.

Rules for every check (the lessons of the `pr-ui-review` skill; when it is
installed, add its *The captures* and *The claims* sections to the brief):

- **A 200 is not the page you asked for.** Record the URL the check ended on;
  a login wall or a redirect to another page is `blocked`, not `pass`.
- **Establish the precondition, then capture.** A flag, a variant or a user
  state must be set and read back before the screenshot; label the case with
  the arm it shows.
- **Screenshot the end state, full page**, at the case's viewport, saved as
  PNG, JPEG or WebP in `.start-story/<story>/evidence/`, named
  `step<n>-<case>.png`. One screenshot of the failure too, when there is one.
- **Record the journey when the browser can** (Claude in Chrome's `gif_creator`):
  one GIF per check, from the first click to the end state, saved in the same
  folder as `step<n>-<case>.gif` and named in the result's `clip`. The board
  shows it beside the screenshots, and with `pr` sharing the report attaches it:
  a reviewer sees the feature work without running it. No recorder, no clip.
- Check the console and failed requests; ignore requests the browser aborted
  on navigation.
- **Never claim a check that did not run.** A disabled control, a silent no-op
  or a missing precondition is `blocked` with the reason.
- **A check with a design is compared with it** (the brief carries each
  check's `design` from the check list, nothing else of the plan):
  - `figma`: fetch the frame with the Figma MCP's `get_screenshot` (file key
    and node id from the link: `figma.com/design/<key>/…?node-id=12-34` →
    `12:34`), and read its sizes, spacing, colours and text with
    `get_design_context` where the picture leaves doubt. Capture the page at
    the frame's width.
  - `prototype`: open it in the browser at the case's viewport, reach the same
    state, and save that capture as `step<n>-<case>-design.png` next to the
    page's screenshot.
  - Compare layout, hierarchy, spacing, colour, type and copy. Real data, a
    font's rendering and anti-aliasing are not deviations; a missing element,
    another order, another colour or other copy is. Name each deviation with
    what the design shows and what the page shows.

Output contract — `.start-story/<story>/results.json`: the request id and one
object per check id from the approved list, and nothing else returned:

```json
{ "request": "<the id from LOOP start verify>",
  "results": [
    { "id": "1-uk-mobile", "step": 1, "text": "<goal, verbatim>", "case": "UK · mobile", "verdict": "pass",
      "note": "what it saw, one or two sentences", "url": "<URL it ended on>",
      "browser": "chrome", "environment": "<base URL / deployment>", "evidence": ["step1-uk-mobile.png"],
      "design": { "reference": "figma:<key>:<node id>", "verdict": "match", "note": "deviations, or what was compared" } }
  ] }
```

The verifier may add `"friction": "<what in the brief, the app or the browser tooling was wrong, missing or slow>"`
beside `request`, as its report's last line says; the retro reads it
(`LOOP friction`).

`design` appears only for a check that has one. `reference` is
`figma:<key>:<node id>` for a Figma frame, or the prototype capture's file name
(also listed in `evidence`); `verdict` is `match` or `deviates`. A `deviates`
fails the check: `LOOP back verify build` with the deviations, or, when the
human accepts it as it is, add `"accepted":"human: <their reason>"` to that
`design` and name it in the report.

`verdict` is `pass`, `fail` or `blocked`. Every id appears exactly once; no
invented ids. `evidence` is always a list. A `pass` counts only with all of
this, checked by the script against the approved list and the request:

- `step` is the check's Test Step number and `case` its case label, exactly as
  approved (`case` is left out when the approved check has none);
- `text` quotes the goal;
- `url` is the URL the check ended on;
- `environment` is the environment URL of the request, as printed.

Hand the brief to a fresh `story-loop:verifier-opus` with nothing else;
when the matrix has 7+ checks that do not mutate conflicting global flags/state
concurrently, split them across two parallel verifiers and merge their `results`
into the one file (keeps each verifier's context short and cuts wall time). The verifier never writes data with JavaScript in the page; a
check that needs data the set-up did not make is `blocked`, and you fix the
set-up.

## Then you

- **Inspect every screenshot in a clean context, not this conversation.** Reading
  10+ full-page PNGs into the conductor's long-lived session bloats every later
  turn by tens of thousands of image tokens. Start one fresh
  `story-loop:verifier-opus` (visual-audit mode, independent of the verifier
  that captured them) given only the approved check list, `results.json`, and
  the paths in `.start-story/<story>/evidence/`; it reads every screenshot and
  reports in under 250 words whether each image matches its check and verdict,
  flagging any layout overlap, missing element, broken asset, wrong page or
  login wall. Only `Read` a specific screenshot in this session yourself when
  the visual audit flags an anomaly (or when there are 1–2 screenshots total).
- `LOOP pass verify "<n checks, browser>"`. The script refuses unless the
  results carry this attempt's request id, the code is still the committed
  code that request named, every approved check id is reported once and is
  `pass` with its step, case, goal text, final URL and environment, and its
  screenshots are complete PNG/JPEG/WebP files inside the
  evidence folder — so this cannot be passed on a claim, a subset, an old
  attempt or other code (going back to build moves the old results to
  `attempts/<n>/`). What it cannot see: code that was changed while the
  browser ran and put back before the pass. Leave the checkout alone meanwhile.
- A `fail` → `LOOP back verify build "<goal and note>"`; after the fix a fresh
  verifier re-runs the affected checks.

**A later attempt keeps passes when only tests changed, or for checks whose
approved `watch` globs did not change.** `LOOP start verify` on attempt 2 or
later compares HEAD with the commit the last passes covered. When the check
list and environment are the same and only test files changed, every earlier
pass is carried automatically. When application code changed, checks without
`watch` rerun in full; a check with a human-approved `"watch"` list of path
globs (recorded in `LOOP checks set` at sign-off) is carried automatically when
zero changed application files match its globs. Carried passes are written into
`results.json` already, marked `carried`, their screenshots copied into the
evidence folder. Changing the check list or
the environment reopens a verify that already ran; publication stays blocked
until results cover the new list. The output names the checks the browser still runs
and why. Brief the verifier with only those, then add its rows to the file and
keep the carried ones. A row marked `carried` that the plan did not carry is
refused. Name the carried checks in the report.
- A `blocked` you cannot fix → `LOOP block verify "<what is missing>"`.

The board's *Tested in the browser* section shows these checks and
screenshots as they arrive; that is the human's report of what was tested. It
counts a check only when the script accepts it for the current request: a
result of an earlier request, a duplicate or one without its screenshot stays
visible as "not accepted", with the reason.

If the `deliver-story` skill is installed, its *In the monolith* section has
the server command, test-data endpoints and flags for that repo.
