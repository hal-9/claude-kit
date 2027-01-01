#!/usr/bin/env node
// story-loop board: serves one page and streams the run to it.
//   node server.mjs [--root <repo>] [--port 4317] [--demo | --replay <story>] [--open-after 10 | --no-open]
// --replay plays an ended run of <story> back from its record in <repo>/.start-story/<story>/.
// It only reads: .start-story/active.json, .start-story/events.jsonl and git.
// The one thing it starts is `claude -p` for an "explain" request: only the
// Read, Grep and Glob tools exist in it, no MCP servers, bounded in time and count.
import { createServer } from 'node:http'
import { readFileSync, readdirSync, writeFileSync, appendFileSync, statSync, existsSync, mkdtempSync, mkdirSync, realpathSync, openSync, fstatSync, closeSync, cpSync, rmSync, constants } from 'node:fs'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash, randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { GRAPH, paths, newRun, move, save, emit, readInbox, addNote, deliver, readResults, resultsFile, readSignoff, PATTERNS, catalog, evidenceDir, runDir, staleStages, gateProblems, headCommit, headTree, verifyReport, diffBase, imageProblem, runKey, migrate, parkedRuns, steer as steerRun } from '../scripts/loop.mjs'
import { record, diagDir, readEvents as readDiag } from '../scripts/diag.mjs'
import { usage, readLedger, readHandled, typicalDurations } from '../scripts/ledger.mjs'
import { recording, stateAt, EXPLAIN, VERBS } from './replay.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
// Every state change carries this, read from the page the board served. Another local process
// (an agent's curl, a page in the verifier's browser) cannot answer for the human without it.
const TOKEN = randomBytes(16).toString('hex')
const argv = process.argv.slice(2)
const flag = name => { const i = argv.indexOf(`--${name}`); return i < 0 ? undefined : argv[i + 1] ?? true }
// An unknown flag (--help) must not start a real board, whose setup check writes to the repo.
const USAGE = 'usage: node server.mjs [--root <repo>] [--port <n>] [--demo | --replay <story>] [--open-after <s> | --no-open] | --root <repo> --export <file.html>'
const TAKES = new Set(['--root', '--port', '--replay', '--open-after', '--export'])
for (let i = 0; i < argv.length; i++) {
  if (TAKES.has(argv[i])) { i++; continue }
  if (!['--demo', '--no-open'].includes(argv[i])) { console.error(`story-loop board: unknown argument "${argv[i]}"\n${USAGE}`); process.exit(argv[i] === '--help' || argv[i] === '-h' ? 0 : 2) }
}
const DEMO = argv.includes('--demo')
// A replay reads the recorded run from SRC and plays it into a scratch ROOT, so the
// repo's own .start-story is never written. SCRIPTED: no gate to ask, as in the demo.
const REPLAY = typeof flag('replay') === 'string' ? flag('replay') : null
const SCRIPTED = DEMO || REPLAY !== null
const SRC = REPLAY ? resolve(flag('root') ?? process.cwd()) : null
let REC = null
if (REPLAY) try { REC = recording(SRC, REPLAY) } catch (error) { console.error(`story-loop board: ${error.message}`); process.exit(1) }
const ROOT = SCRIPTED ? mkdtempSync(join(tmpdir(), `story-loop-${DEMO ? 'demo' : 'replay'}-`)) : resolve(flag('root') ?? process.cwd())
// --port wins; else the port `loop.mjs worktree` gave this checkout; else 4317. Without
// --port, a taken port moves the board to the next free one (parallel runs).
const ASKED_PORT = flag('port')
let PORT = Number(ASKED_PORT ?? (() => { try { return JSON.parse(readFileSync(join(ROOT, '.start-story', 'ports.json'), 'utf8')).board } catch { return undefined } })() ?? 4317)
let tries = 0
const P = paths(ROOT)
// The skill tells the agent to open the board, and an agent can forget. When no page has
// connected --open-after seconds after start, the server opens the default browser itself.
// --export writes the board as one self-contained page for a reviewer who is not at this machine:
// the run as it stands, the walkthrough and map, the sign-off and every screenshot, read-only.
const EXPORT = typeof flag('export') === 'string' ? resolve(flag('export')) : null
const OPEN_AFTER = argv.includes('--no-open') || EXPORT ? null : Number(flag('open-after') ?? 10)
let connected = false

const QUESTIONS = {
  explain: 'Explain what this change does and how the code in this file is structured. Plain language, no line-by-line walkthrough.',
  why_here: 'Explain why this logic lives in this file and layer, and where else in the codebase the same kind of thing lives.',
  connects: 'Explain how this file connects to the rest of the change and the codebase: who calls it, what it calls, what data flows through.',
  quiz: 'Write four short questions that check whether a developer understood how this change is built, not its lines: which component owns what, why it sits where it does, how a request travels through it, and one trade-off that was accepted. Put the answers at the end under "Answers".',
}

const git = (...args) => execFileSync('git', args, { cwd: SRC ?? ROOT, encoding: 'utf8', maxBuffer: 16 << 20 })
// The code a replay shows is the commit the run pushed (or last checked), not HEAD today.
const END = REC ? REC.run.pushed?.sha ?? REC.run.evidence?.quality?.commit ?? 'HEAD' : 'HEAD'
const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null } }
// An unreadable notes file shows on the board as what it is, never as "no notes".
const inbox = run => {
  if (!run) return []
  try { return readInbox(ROOT, run) } catch (error) { return [{ id: '!', status: 'queued', kind: 'note', ts: new Date().toISOString(), text: error.message }] }
}
const readEvents = () => {
  // A torn last line (a write in progress, a crash) loses that line, not the whole feed.
  let text = ''
  try { text = readFileSync(P.events, 'utf8') } catch { return [] }
  return text.split('\n').filter(Boolean).flatMap(l => { try { return [JSON.parse(l)] } catch { return [] } })
}
const EXPLAIN_SECONDS = 180
const EXPLAIN_MAX = 2
const EXPLAIN_OUTPUT_MAX = 256 << 10
const BODY_MAX = 20_000
let explaining = 0
// One explanation slot, taken before the first await so requests arriving together
// cannot all pass the limit; the release runs once whatever path ends the request.
function takeSlot() {
  explaining++
  let held = true
  return () => { if (held) { held = false; explaining-- } }
}
// With no active run, the board keeps showing the run that ended last (its retro done,
// its human review a follow-up), so the end of a run is never a blank page.
function lastEnded() {
  if (SCRIPTED) return null
  let best = null, dirs = []
  try { dirs = readdirSync(P.dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name) } catch { return null }
  for (const d of dirs) {
    let names = []
    try { names = readdirSync(join(P.dir, d)) } catch { continue }
    for (const n of names) { const m = /^run-(\d+)\.json$/.exec(n); if (m && (!best || Number(m[1]) > best.at)) best = { at: Number(m[1]), file: join(P.dir, d, n) } }
  }
  return best
}
const shownFile = () => existsSync(P.active) ? P.active : lastEnded()?.file ?? P.active
const shown = () => { const run = readJson(shownFile()); return run?.stages ? migrate(run) : run }
const stamp = file => { try { const s = statSync(file); return `${s.mtimeMs}:${s.size}` } catch { return '' } }

// The commit a run's change ends at: a replay's recorded end; for a run that has ended (the
// checkout may be on other work by now, an export reads it later), its published commit;
// for the active run, the checkout itself (null: the working tree, as the live board shows it).
const endOf = run => REC ? END : !SCRIPTED && !existsSync(P.active) && run?.pushed?.sha ? run.pushed.sha : null
function mergeBase(run) {
  const end = endOf(run) ?? 'HEAD'
  try { return git('merge-base', diffBase(git, run?.base || 'main'), end).trim() } catch { return end }
}
function changes(run) {
  if (DEMO) return DEMO_CHANGES
  // A replay shows the change once the build has started, as the live board did.
  if (REPLAY && (!run || run.stages?.build?.status === 'pending')) return []
  try {
    // -z keeps odd file names literal; --no-renames lists a rename as its real old and new path,
    // so every entry is a path the diff endpoint can be asked for.
    return git('diff', '--numstat', '-z', '--no-renames', mergeBase(run), ...(endOf(run) ? [endOf(run)] : [])).split('\0').filter(Boolean).map(entry => {
      const [added, removed, ...file] = entry.split('\t')
      return { file: file.join('\t'), added: Number(added) || 0, removed: Number(removed) || 0 }
    })
  } catch { return [] }
}
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', ...(DEMO ? { '.svg': 'image/svg+xml' } : {}) }
// What the gate makes of the results on disk, asked of the gate itself (verifyReport),
// never worked out a second time here: a row is "accepted" only when it counts as
// passing evidence for the request that is current now.
function gate(run) {
  if (!run || SCRIPTED) return null
  try { return verifyReport(ROOT, run) } catch (error) { return { problem: error.message, rows: [], accepted: 0, total: 0, request: null, results_request: null, provenance: null } }
}
// The verifier's checks, with each screenshot as a URL this server can serve, and
// for every row whether it is accepted and, if not, why. A rejected row stays on
// the page with its reason; it only never counts.
function results(run, report = gate(run)) {
  const list = run && readResults(ROOT, run)
  if (!Array.isArray(list)) return []
  // The file is the verifier's, written while we read: a row of the wrong shape is shown as invalid, not trusted and not dropped.
  return list.map((r, i) => {
    const row = r && typeof r === 'object' && !Array.isArray(r) ? r : {}
    const problem = row !== r ? 'this result is not an object'
      : typeof row.id !== 'string' ? 'this result has no id'
      : row.evidence !== undefined && !(Array.isArray(row.evidence) && row.evidence.every(f => typeof f === 'string')) ? 'evidence must be a list of screenshot file names'
      : null
    // A recorded journey (clip) is shown after the screenshots, as one more picture of the check.
    const evidence = problem ? [] : [...(row.evidence ?? []), ...(typeof row.clip === 'string' ? [row.clip] : [])].map(file => `/evidence/${encodeURIComponent(basename(file))}`)
    if (problem) return { ...row, id: typeof row.id === 'string' ? row.id : `invalid-${i + 1}`, step: Number.isInteger(row.step) ? row.step : 0, verdict: 'blocked', note: `Invalid result in results.json: ${problem}.`, evidence, accepted: false, rejected: problem }
    // The demo has no gate to ask; there a pass is taken as the script wrote it.
    const judged = report ? report.rows[i] : { accepted: row.verdict === 'pass', reason: null }
    return { ...row, evidence, accepted: Boolean(judged?.accepted), rejected: row.verdict === 'pass' && !judged?.accepted ? judged?.reason ?? 'not accepted' : null }
  })
}
// The numbers and the one decision the "Tested in the browser" section shows.
// all_accepted is the gate's own answer: every approved check accepted for the
// current request, and the evidence not stale for the code that is HEAD now.
function tested(run, report = gate(run), rows = results(run, report)) {
  if (!run) return null
  const checks = Array.isArray(run.checks) ? run.checks : null
  const stale = (SCRIPTED ? (run.stale ?? []) : staleStages(ROOT, run)).includes('verify')
  const approved = new Set((checks ?? []).map(c => c.id))
  const accepted = report ? report.accepted : rows.filter(r => r.accepted && approved.has(r.id)).length
  const all = report ? report.problem === null : Boolean(checks?.length) && accepted === checks.length && rows.every(r => approved.has(r.id))
  return {
    request: report?.request ?? null, results_request: report?.results_request ?? null,
    // Results written for another request are old evidence: shown, never counted.
    current: report ? report.results_request !== null && report.results_request === report.request : true,
    accepted, total: checks?.length ?? 0, reported: rows.length, problem: report?.problem ?? null,
    all_accepted: all && !stale, provenance: report?.provenance ?? run.stages?.verify?.provenance ?? null,
  }
}
// Working time, not wall time: a wait, a block, or the end of the retro pauses the run
// until the next move picks the work up again (a follow-up's start resumes it).
function pauses(events) {
  let paused_ms = 0, since = null
  for (const e of events) {
    if (e.kind !== 'stage' || !e.verb || !e.ts) continue
    const at = Date.parse(e.ts)
    if (e.verb === 'wait' || e.verb === 'block' || (['pass', 'skip'].includes(e.verb) && e.stage === 'retro')) { since ??= at; continue }
    if (since !== null) { paused_ms += at - since; since = null }
  }
  return { paused_ms, paused_since: since === null ? null : new Date(since).toISOString() }
}
// Which question a stage waiting on the human asks: an answer must name it back. The contract's
// question is the sign-off version on the page, so an answer to an earlier version is not this one's.
const signoffRev = (run, id) => id === 'contract' ? run?.signoff?.revision ?? null : null
const questionId = (st, rev = null) => createHash('sha256').update(String(st?.reason ?? '') + (st?.card ? `\ncard ${JSON.stringify(st.card)}` : '') + (rev ? `\nsign-off version ${rev}` : '')).digest('hex')
const waitsOnHuman = st => st?.status === 'waiting' && st.waiting_on === 'human'
// The run as the page sees it: the state file plus which gates do not hold for the code now.
// How long each stage usually takes here, from the feeds earlier runs left in .start-story/<story>/.
// ponytail: read once per server start; a run that ends while the board is up counts from its next start.
let TYPICAL = null
function typical() {
  if (TYPICAL) return TYPICAL
  const feeds = []
  try {
    for (const story of readdirSync(P.dir, { withFileTypes: true }).filter(d => d.isDirectory()))
      for (const f of readdirSync(join(P.dir, story.name)).filter(f => /^events-\d+\.jsonl$/.test(f)))
        feeds.push(readFileSync(join(P.dir, story.name, f), 'utf8').split('\n').filter(Boolean).flatMap(l => { try { return [JSON.parse(l)] } catch { return [] } }))
  } catch { /* no earlier runs */ }
  return (TYPICAL = { runs: feeds.length, stages: feeds.length ? typicalDurations(feeds) : {} })
}
// Runs parked at their review, with what reviewers did on the PR since. The PR is read with gh
// in the background, at most every five minutes a run, so a page load never waits on GitHub.
const ACTIVITY_MS = 5 * 60_000
const activity = new Map()
function parkedList() {
  if (SCRIPTED) return null
  let list = []
  try { list = parkedRuns(ROOT) } catch { return [] }
  return list.map(({ story, run }) => {
    const seen = activity.get(story)
    if (run.pr && (!seen || Date.now() - seen.at > ACTIVITY_MS) && !seen?.busy) {
      activity.set(story, { ...seen, at: Date.now(), busy: true })
      import('../scripts/github.mjs').then(gh => activity.set(story, { at: Date.now(), now: gh.prActivity(ROOT, run) }))
        .catch(error => activity.set(story, { at: Date.now(), error: error.message }))
    }
    return { story, pr: run.pr ?? null, title: run.title ?? null, why: run.parked?.why ?? null, since: run.parked?.at ?? null,
      before: run.parked?.activity ?? null, now: activity.get(story)?.now ?? null }
  })
}
function view(run) {
  if (!run) return run
  const stages = Object.fromEntries(Object.entries(run.stages ?? {}).map(([id, st]) => [id, waitsOnHuman(st) ? { ...st, question_id: questionId(st, signoffRev(run, id)) } : st]))
  // The gate decision publication and the CLI use: which done stages do not hold for the code now, and why.
  const gates = SCRIPTED ? Object.fromEntries((run.stale ?? []).map(id => [id, 'covered older code'])) : gateProblems(ROOT, run)
  return { ...run, stages, parked_runs: SCRIPTED ? run.parked_runs ?? [] : parkedList(), run_key: runKey(run), typical: SCRIPTED ? null : typical(), ended: !SCRIPTED && !existsSync(P.active), ...pauses(readEvents()), stale: Object.keys(gates), gates, head: SCRIPTED ? 'demo' : headCommit(ROOT) }
}
// Evidence is served over loopback only; the boundary matters only to a writer able to
// put a symlink (or a swapped file) into the evidence folder. Only a regular image file
// whose real path is inside that folder is served, read from the descriptor that was checked.
const EVIDENCE_MAX_BYTES = 20 << 20
function evidenceShot(run, name) {
  const type = IMAGE_TYPES[extname(name).toLowerCase()]
  if (!run || !type || name !== basename(name) || name === '..') return null
  const dir = evidenceDir(ROOT, run)
  // The demo's stand-in screenshots are SVG, which the image check rightly refuses.
  if (!(DEMO && type === 'image/svg+xml') && imageProblem(dir, name)) return null
  let real, checked
  try { real = realpathSync(join(dir, name)); checked = statSync(real) } catch { return null }
  if (!real.startsWith(realpathSync(dir) + sep)) return null
  let fd
  try { fd = openSync(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)) } catch { return null }
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.dev !== checked.dev || st.ino !== checked.ino || st.size > EVIDENCE_MAX_BYTES) return null
    return { type, data: readFileSync(fd) }
  } finally { closeSync(fd) }
}
// Rows and summary from one reading of the gate, so they can never disagree.
function testedView(run) {
  const report = gate(run)
  const rows = results(run, report)
  return { results: rows, tested: tested(run, report, rows) }
}
const inboxPath = run => run ? join(runDir(ROOT, run), 'inbox.json') : ''
const diffOf = (run, file) => DEMO ? DEMO_DIFFS[file] ?? DEMO_DIFF : git('diff', '--no-renames', mergeBase(run), ...(endOf(run) ? [endOf(run)] : []), '--', file)

// The walkthrough as written for some commit, with the code it explains taken from git
// now (never from the walkthrough itself) and the mutant outcomes per line: what a test
// catches when that line changes. `current` is false once HEAD moved on.
function walkthrough(run) {
  if (!run) return null
  const w = DEMO ? DEMO_WALKTHROUGH : readJson(join(runDir(ROOT, run), 'walkthrough.json'))
  if (!w) return null
  const known = new Set(changes(run).map(c => c.file))
  const files = [...new Set([...(w.chapters ?? []).flatMap(c => (c.changes ?? []).map(x => x.file)), ...(w.tests ?? []).map(t => t.file)])].filter(f => known.has(f))
  const m = DEMO ? DEMO_MUTANTS : run.evidence?.mutants ?? {}
  const mutants = Object.entries(m.outcomes ?? {}).map(([id, outcome]) => {
    const parts = id.split(':')
    return { file: parts.slice(0, -2).join(':'), line: Number(parts.at(-2)), outcome, accepted: m.dispositions?.[id] ?? null }
  }).filter(x => known.has(x.file) && Number.isInteger(x.line))
  return {
    walkthrough: w, mutants, patterns: patternsOf(w.map),
    diffs: Object.fromEntries(files.map(f => [f, diffOf(run, f)])),
    current: SCRIPTED || w.tree === (endOf(run) ? (() => { try { return git('rev-parse', `${endOf(run)}^{tree}`).trim() } catch { return null } })() : headTree(ROOT)),
  }
}

// The catalog entries a map names: the board teaches them, no model reads them.
const entries = () => { try { return SCRIPTED && !REPLAY ? PATTERNS : catalog(SRC ?? ROOT) } catch { return PATTERNS } }
const patternsOf = map => { const all = entries(); return Object.fromEntries((map?.nodes ?? []).flatMap(n => [n.pattern?.id, ...(n.practices ?? []).map(p => p.id)]).flatMap(id => { const p = all.find(x => x.id === id); return p ? [[p.id, p]] : [] })) }
// The page the human approves, the version before it (the page marks what changed),
// and the question it answers while the contract still waits on them.
function signoff(run) {
  if (!run) return null
  const s = DEMO ? DEMO_SIGNOFF : readSignoff(SRC ?? ROOT, run)
  if (!s) return null
  const prev = DEMO ? null : readJson(join(runDir(SRC ?? ROOT, run), 'signoff.prev.json'))
  return { signoff: s, prev, patterns: patternsOf(s.map), repo: run.repo ?? null, pr: run.pr ?? null }
}

// The learning loop, both ways: what earlier runs taught (the contract was checked
// against it) and what this run's retro recorded, with how often each pattern recurs.
function learned(run) {
  // The demo's ledger gets this run's line at its retro, as the real one does.
  // A replay sees the ledger as it stood: this run's own line only once its retro has ended.
  const entries = DEMO ? [...DEMO_LEDGER, ...(run.lessons ? [{ run: runKey(run), story: run.story, lessons: run.lessons }] : [])]
    : REPLAY ? readLedger(SRC).filter(e => e.run !== runKey(run) || run.stages?.retro?.status === 'passed') : readLedger(ROOT)
  let handled = {}
  try { handled = DEMO ? {} : readHandled(SRC ?? ROOT) } catch {}
  const patterns = new Map()
  for (const e of entries) for (const l of e.lessons ?? []) {
    const p = patterns.get(l.pattern) ?? { pattern: l.pattern, runs: new Set(), checks: new Set(), proposal: l.proposal ?? null, stories: new Set() }
    p.runs.add(e.run); p.checks.add(l.check); if (e.story) p.stories.add(e.story)
    patterns.set(l.pattern, p)
  }
  return {
    lessons: run.lessons ?? null, runs: entries.length,
    patterns: [...patterns.values()].map(p => ({ pattern: p.pattern, runs: p.runs.size, checks: [...p.checks], proposal: p.proposal, stories: [...p.stories], handled: handled[p.pattern] ?? null }))
      .sort((a, b) => b.runs - a.runs),
  }
}

// ---- http ------------------------------------------------------------------

const clients = new Set()
const send = (res, message) => res.write(`data: ${JSON.stringify(message)}\n\n`)
const broadcast = message => { for (const res of clients) send(res, message) }

// One bad file must not take the board down: the tick is skipped and tried again.
const tick = (fn, ms) => setInterval(() => { try { fn() } catch (error) { console.error(`story-loop board: ${error.message}`) } }, ms)
let seen = { run: '', events: 0, changes: '' }
tick(() => {
  if (!clients.size) return
  const runStamp = stamp(shownFile())
  if (runStamp !== seen.run) { seen.run = runStamp; broadcast({ type: 'run', run: view(shown()) }) }
  const events = readEvents()
  // A new run starts a new events file: the pages reload their snapshot instead of mixing runs.
  if (events.length < seen.events) { seen.events = 0; broadcast({ type: 'reload' }) }
  events.slice(seen.events).forEach((event, i) => broadcast({ type: 'event', event, seq: seen.events + i + 1 }))
  seen.events = events.length
  const run = shown()
  const inboxStamp = stamp(inboxPath(run))
  // Whether a result counts depends on the run too (a new request, a changed check list), not on the file alone.
  const resultsStamp = run ? `${stamp(resultsFile(ROOT, run))}|${runStamp}` : ''
  if (resultsStamp !== seen.results) { seen.results = resultsStamp; broadcast({ type: 'results', ...testedView(run) }) }
  if (inboxStamp !== seen.inbox) { seen.inbox = inboxStamp; broadcast({ type: 'inbox', inbox: inbox(run) }) }
}, 700)
tick(() => {
  if (!clients.size) return
  const run = shown()
  const list = changes(run)
  const key = JSON.stringify(list)
  if (key !== seen.changes) { seen.changes = key; broadcast({ type: 'changes', changes: list }) }
  // A new commit can make passed evidence stale without the state file changing.
  const head = SCRIPTED ? '' : headCommit(ROOT)
  if (head !== seen.head) { seen.head = head; broadcast({ type: 'run', run: view(run) }); broadcast({ type: 'results', ...testedView(run) }) }
}, 5000)

// A stage that starts waiting on the human while no page is open brings the board to them.
let asked = ''
const openBrowser = (url, why) => execFile(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], error => record(ROOT, 'board.open', { outcome: error ? 'failed' : 'opened', reason: error?.message ?? why, url }))
tick(() => {
  if (SCRIPTED || OPEN_AFTER === null) return
  const run = readJson(P.active)
  const key = Object.entries(run?.stages ?? {}).filter(([, st]) => waitsOnHuman(st)).map(([id, st]) => `${runKey(run)}:${id}:${st.attempt ?? 1}:${questionId(st, signoffRev(run, id))}`).join('|')
  if (key && key !== asked && connected && !clients.size) openBrowser(`http://127.0.0.1:${PORT}`, 'a stage waits on the human and no page is open')
  asked = key
}, 2000)

function body(req) {
  return new Promise((ok, no) => {
    let settled = false, bytes = 0
    const chunks = []
    const done = (fn, val) => { if (!settled) { settled = true; fn(val) } }
    req.on('data', chunk => {
      if (settled) return
      bytes += chunk.length
      if (bytes > BODY_MAX) { req.destroy(); return done(no, new Error('too large')) }
      chunks.push(chunk)
    })
    req.on('error', error => done(no, error))
    req.on('aborted', () => done(no, new Error('aborted')))
    req.on('end', () => { try { done(ok, JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (error) { done(no, error) } })
  })
}

// `claude -p` started from here has no login of its own when the CLI was only ever
// used inside the desktop app; it then prints "OAuth session expired" as if it were
// the answer. Ask first. A yes is remembered for five minutes, a no never.
const NOT_SIGNED_IN = 'The explanations run the `claude` CLI, and it is not signed in on its own (the desktop app\'s session does not carry over). In a terminal run `claude auth login`, then ask again.'
let signedInUntil = 0
let checking = null
// Requests that arrive while a check runs share it.
function signedIn() {
  if (Date.now() < signedInUntil) return Promise.resolve(true)
  return checking ??= new Promise(done => execFile('claude', ['auth', 'status'], { timeout: 15_000 }, (_error, stdout) => {
    let yes = false
    try { yes = JSON.parse(stdout).loggedIn === true } catch {}
    if (yes) signedInUntil = Date.now() + 5 * 60_000
    checking = null
    done(yes)
  }))
}

async function explain(req, res) {
  if (!/^application\/json/.test(req.headers['content-type'] ?? '')) return text(res, 415, 'json only')
  if (explaining >= EXPLAIN_MAX) return text(res, 429, `${EXPLAIN_MAX} explanations are already running; wait for one to finish`)
  const release = takeSlot()
  // The page closed or cancelled: the work stops with it, or never starts.
  let gone = false, cancel = null
  res.on('close', () => { gone = true; cancel?.() })
  let child
  try {
    const { file, question, text: custom } = await body(req)
    const run = readJson(P.active)
    const known = changes(run).map(c => c.file)
    // Trust boundary: the page may only ask about files that are part of this change.
    if (file && !known.includes(file)) return text(res, 400, 'that file is not part of this change')
    const ask = question === 'custom' ? String(custom ?? '').slice(0, 500) : QUESTIONS[question]
    if (!ask) return text(res, 400, 'unknown question')
    // The explainer reads the repo as it is today, not the code the replayed run ended on.
    if (REPLAY) return text(res, 503, 'Explanations are off in a replay: they would read today\'s code, not this run\'s.')
    if (!DEMO && !(await signedIn())) return text(res, 503, NOT_SIGNED_IN)
    if (gone) return
    const head = DEMO ? 'demo' : headCommit(ROOT) ?? ''
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-story-loop-head': head })
    if (DEMO) return res.end(question === 'quiz' ? DEMO_QUIZ : DEMO_ANSWER)
    const prompt = [
      `You are explaining a code change to the developer who owns it and wants to understand it, not to review it.`,
      `Story ${run?.story ?? ''}${run?.title ? `: ${run.title}` : ''}. Changed files: ${known.join(', ')}.`,
      file ? `Focus on ${file}. Its diff:\n\n${diffOf(run, file).slice(0, 30_000)}` : 'Cover the change as a whole; read the files you need.',
      ask,
      'Read the surrounding code before answering. Under 250 words, markdown, name real files and methods.',
    ].join('\n\n')
    // --tools makes Read, Grep and Glob the only tools that exist (--allowedTools alone
    // only skips their prompts); --strict-mcp-config with no config loads no MCP server.
    child = spawn('claude', ['-p', prompt, '--tools', 'Read,Grep,Glob', '--allowedTools', 'Read,Grep,Glob',
      '--strict-mcp-config', '--no-session-persistence'], {
      cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], detached: true, env: { ...process.env, STORY_LOOP_EXPLAINER: '1' },
    })
    const began = Date.now()
    record(ROOT, 'board.explain', { outcome: 'started', question, file })
    let written = 0, stderr = '', finished = false, ended = null
    const stop = () => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }
    cancel = () => { if (!finished) { ended ??= 'cancelled'; stop() } }
    const timer = setTimeout(() => { ended = 'timeout'; if (!res.writableEnded) res.write(`\n\n_Stopped: no answer within ${EXPLAIN_SECONDS} seconds._`); stop() }, EXPLAIN_SECONDS * 1000)
    const done = (outcome, reason) => {
      if (finished) return
      finished = true; release(); clearTimeout(timer)
      record(ROOT, 'board.explain', { outcome: ended ?? outcome, reason, question, file, elapsed_ms: Date.now() - began })
    }
    child.stdout.on('data', chunk => {
      if (written >= EXPLAIN_OUTPUT_MAX) return
      written += chunk.length
      res.write(chunk)
      if (written >= EXPLAIN_OUTPUT_MAX) { ended = 'too long'; res.write(`\n\n_Stopped: the answer passed ${EXPLAIN_OUTPUT_MAX >> 10} KB._`); stop() }
    })
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000) })
    child.on('error', error => { done('failed', error.message); if (!res.writableEnded) res.end(`_Could not start claude: ${error.message}_`) })
    child.on('close', code => {
      done(code === 0 ? 'ok' : 'failed', code === 0 ? undefined : `exit ${code ?? 'killed'}`)
      if (res.writableEnded) return
      res.end(code === 0 || written ? '' : `_The explanation failed (exit ${code ?? 'killed'})${stderr ? `: ${stderr.trim().split('\n').at(-1)}` : ''}_`)
    })
  } finally {
    // Every path that started no child hands the slot back here; a child's end does it otherwise.
    if (!child) release()
  }
}

const isJson = req => /^application\/json/.test(req.headers['content-type'] ?? '')

// A note from the human for the agent. It only lands in the inbox; the hook or
// the copy button hands it over.
async function steer(req, res) {
  if (!isJson(req)) return text(res, 415, 'json only')
  const { file, finding, kind, text: note, context } = await body(req)
  const run = readJson(P.active)
  if (!run) return text(res, 409, 'no active run')
  if (!['note', 'wrong', 'change', 'fix', 'agree'].includes(kind)) return text(res, 400, 'unknown kind')
  // agree: the human accepts the agent's call on one finding (a parked one waits on exactly that).
  if (kind === 'agree' && !finding) return text(res, 400, 'agree names the finding it is about')
  if (typeof note !== 'string' || !note.trim()) return text(res, 400, 'write what the agent should do')
  if (file && !changes(run).some(c => c.file === file)) return text(res, 400, 'that file is not part of this change')
  if (finding && !run.findings?.some(f => f.id === finding)) return text(res, 400, 'unknown finding')
  const id = addNote(ROOT, {
    kind, file, finding, text: note.trim().slice(0, 2000),
    context: typeof context === 'string' ? context.replace(/\s+/g, ' ').slice(0, 400) : undefined,
  })
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ id }))
}

// The human answers the question a stage is waiting on: yes, or no with what to do
// instead. It lands in the inbox like any note; the conductor's waiter hands it over.
// The answer names the question the page showed (run, stage, attempt, question id):
// one for an older run, attempt or question is refused, and sending it twice is one note.
async function answer(req, res) {
  if (!isJson(req)) return text(res, 415, 'json only')
  const { stage, text: said, run: key, attempt, question_id: qid, option, ...sent } = await body(req)
  let { verdict } = sent
  const run = readJson(P.active)
  if (!run) return text(res, 409, 'no active run')
  const st = run.stages?.[stage]
  if (!waitsOnHuman(st)) return text(res, 409, 'that stage is not waiting on you any more')
  const signoff = signoffRev(run, stage)
  if (key !== runKey(run) || attempt !== (st.attempt ?? 1) || qid !== questionId(st, signoff)) return text(res, 409, 'that question is no longer the one waiting; reload the board')
  // An option of the question's card: the default one is the yes, any other a no that names what to do instead.
  const picked = option === undefined ? null : (st.card?.options ?? []).find(o => o.label === option)
  if (option !== undefined && !picked) return text(res, 400, 'that is not one of the options')
  if (picked) verdict = picked.default ? 'yes' : 'no'
  if (!['yes', 'no'].includes(verdict)) return text(res, 400, 'answer yes or no')
  const why = picked ? (picked.default ? '' : `take the option "${picked.label}": ${picked.then}`) : typeof said === 'string' ? said.trim().slice(0, 2000) : ''
  if (verdict === 'no' && !why) return text(res, 400, 'say what the agent should do instead')
  // No await between this check and addNote: two submissions cannot both pass it.
  const same = readInbox(ROOT, run).find(n => n.kind === 'answer' && n.run === key && n.stage === stage && n.attempt === attempt && n.question_id === qid && n.verdict === verdict && (n.text ?? '') === why)
  const id = same?.id ?? addNote(ROOT, { kind: 'answer', stage, verdict, text: why || undefined, question: st.reason ?? undefined, run: key, attempt, question_id: qid, signoff: signoff ?? undefined })
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ id }))
}

// A steering directive from the board: pause, hold before a stage, resume, withdraw. The loop
// enforces it at the next stage boundary; the answer says whether it is queued, in effect,
// already asked (same) or rejected and why. It names the run the page showed: a stale page acts on nothing.
async function directive(req, res) {
  if (!isJson(req)) return text(res, 415, 'json only')
  const { kind, stage, id, run: key } = await body(req)
  const run = readJson(P.active)
  if (!run) return text(res, 409, 'no active run to steer')
  if (key !== runKey(run)) return text(res, 409, 'that run is no longer the active one; reload the board')
  if (!['pause', 'hold', 'resume', 'withdraw'].includes(kind)) return text(res, 400, 'unknown directive')
  if (kind === 'hold' && !GRAPH.stages.some(s => s.id === stage)) return text(res, 400, 'unknown stage')
  if (kind === 'withdraw' && !/^s\d+$/.test(String(id ?? ''))) return text(res, 400, 'withdraw names a directive')
  let out
  try { out = steerRun(ROOT, { kind, stage, id }, 'board') } catch (error) { return text(res, 400, error.message) }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ directive: out.directive ?? null, result: out.result ?? null, ended: out.ended ?? [] }))
}

// A bundled font by its file name, or null: the name never leaves the fonts folder.
const fontFile = name => { try { return /^[a-z0-9-]+\.woff2$/.test(name) ? readFileSync(join(HERE, 'fonts', name)) : null } catch { return null } }
const json = (res, data) => { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(data)) }
const text = (res, code, message) => { res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8' }); res.end(message) }

let setupInFlight = null
const originHost = value => { try { return new URL(value).host } catch { return null } }
createServer(async (req, res) => {
  try {
    // Local page only: a foreign Host header means another site is talking to us.
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? '')) return text(res, 403, 'local only')
    // A page from another origin may not change anything here, even through a local Host.
    if (req.method !== 'GET' && req.headers.origin && originHost(req.headers.origin) !== req.headers.host) return text(res, 403, 'local page only')
    if (req.method !== 'GET' && req.headers['x-board-token'] !== TOKEN) return text(res, 403, 'the board page only: this request does not carry its token')
    const url = new URL(req.url, 'http://localhost')
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'content-security-policy': "frame-ancestors 'none'" })
      return res.end(readFileSync(join(HERE, 'index.html'), 'utf8').replace('</head>', () => `<meta name="board-token" content="${TOKEN}">\n</head>`))
    }
    if (url.pathname === '/events') {
      // The snapshot is built before any header is sent: a state that cannot be shown answers 500, it does not crash the board.
      const run = shown()
      const events = readEvents()
      const snapshot = { type: 'snapshot', seq: events.length, run: view(run), graph: GRAPH, events: events.slice(-300), changes: changes(run), inbox: inbox(run), ...testedView(run), demo: SCRIPTED, replay: replayState() }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
      send(res, snapshot)
      if (!clients.size) seen.events = events.length
      connected = true
      clients.add(res)
      return req.on('close', () => clients.delete(res))
    }
    if (url.pathname === '/api/diff') {
      const file = url.searchParams.get('file')
      const run = shown()
      if (!changes(run).some(c => c.file === file)) return text(res, 400, 'that file is not part of this change')
      return text(res, 200, diffOf(run, file))
    }
    if (url.pathname === '/api/walkthrough') {
      const data = walkthrough(shown())
      if (!data) return text(res, 404, 'no walkthrough yet')
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      return res.end(JSON.stringify(data))
    }
    if (url.pathname === '/api/signoff') {
      const data = signoff(shown())
      return data ? json(res, data) : text(res, 404, 'no sign-off page yet')
    }
    if (url.pathname === '/api/learned') {
      const run = shown()
      return run ? json(res, learned(run)) : text(res, 404, 'no run')
    }
    // Tokens by stage and model from the transcripts of the sessions that drove the run.
    if (url.pathname === '/api/usage') {
      const run = shown()
      if (!run) return text(res, 404, 'no run')
      if (REPLAY) return json(res, { usage: usage(REC.run, REC.events), transcripts: (REC.run.transcripts ?? []).length })
      // What a run here usually spends: the median over the ledger's other runs, so this one can be read against it.
      const others = DEMO ? [] : readLedger(ROOT).filter(e => e.run !== runKey(run) && e.usage).map(e => Object.values(e.usage.by_stage).reduce((n, b) => n + (b.input ?? 0) + (b.cache_write ?? 0) + (b.cache_read ?? 0) + (b.output ?? 0), 0)).sort((a, b) => a - b)
      return json(res, { usage: DEMO ? DEMO_USAGE : usage(run, readEvents()), transcripts: DEMO ? 2 : (run.transcripts ?? []).length, usual: others.length ? { median: others[others.length >> 1], runs: others.length } : null })
    }
    // The diagnostic record, only for a run started with --diagnostics.
    if (url.pathname === '/api/log') {
      const run = shown()
      if (!run?.diagnostics?.enabled && !DEMO) return text(res, 404, 'this run was started without --diagnostics')
      const { events, unreadable } = DEMO ? { events: DEMO_LOG, unreadable: 0 } : readDiag(diagDir(SRC ?? ROOT, run.story, runKey(run)))
      return json(res, { events: events.slice(-3000), total: events.length, unreadable })
    }
    // The page's fonts, from the folder beside this file: only a plain .woff2 name that is in it, so the page needs nothing from outside.
    if (url.pathname.startsWith('/fonts/')) {
      const font = fontFile(url.pathname.slice('/fonts/'.length))
      if (!font) return text(res, 404, 'not found')
      res.writeHead(200, { 'content-type': 'font/woff2', 'cache-control': 'public, max-age=86400', 'content-security-policy': "default-src 'none'" })
      return res.end(font)
    }
    if (url.pathname.startsWith('/evidence/')) {
      let name
      try { name = decodeURIComponent(url.pathname.slice('/evidence/'.length)) } catch { return text(res, 404, 'not found') }
      const shot = evidenceShot(shown(), name)
      if (!shot) return text(res, 404, 'not found')
      res.writeHead(200, { 'content-type': shot.type, 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'" })
      return res.end(shot.data)
    }
    // Before a run: the setup check (doctor.mjs) as data, for the board's checklist. POST so
    // the origin guard above applies; the check signs a test commit and calls gh.
    if (url.pathname === '/api/setup' && req.method === 'POST') {
      const args = [join(HERE, '..', 'scripts', 'doctor.mjs'), '--json', ...(url.searchParams.get('source') === 'github' ? ['github'] : [])]
      const out = await (setupInFlight ??= new Promise(done => execFile(process.execPath, args, { cwd: ROOT, timeout: 120_000, maxBuffer: 1 << 20 }, (_, stdout) => { setupInFlight = null; done(stdout) })))
      try { JSON.parse(out) } catch { return text(res, 500, 'the setup check did not finish; run doctor.mjs by hand') }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      return res.end(out)
    }
    if (url.pathname === '/api/explain' && req.method === 'POST') return await explain(req, res)
    if (url.pathname === '/api/steer' && req.method === 'POST') return await steer(req, res)
    if (url.pathname === '/api/answer' && req.method === 'POST') return await answer(req, res)
    if (url.pathname === '/api/directive' && req.method === 'POST') return await directive(req, res)
    if (url.pathname === '/api/replay' && req.method === 'POST' && REPLAY) {
      if (!isJson(req)) return text(res, 415, 'json only')
      const { action, speed } = await body(req)
      if (!control(action, speed)) return text(res, 400, 'action is play, pause, next, back or restart')
      return json(res, replayState())
    }
    if (url.pathname === '/api/handover' && req.method === 'POST') {
      if (!isJson(req)) return text(res, 415, 'json only')
      return text(res, 200, deliver(ROOT, 'copied from the board') ?? '')
    }
    text(res, 404, 'not found')
  } catch (error) {
    record(ROOT, 'board.error', { outcome: 'request failed', reason: error.message, path: String(req.url ?? '').split('?')[0] })
    if (res.headersSent) return res.destroy()
    text(res, 500, error.message)
  }
}).on('error', function (error) {
  // Another run's board holds the port: take the next one, unless --port named it.
  if (error.code === 'EADDRINUSE' && ASKED_PORT === undefined && ++tries < 20) return this.listen(++PORT, '127.0.0.1')
  // A board that cannot start says so here and in the run's diagnostics, then gives up.
  record(ROOT, 'board.error', { outcome: 'could not start', reason: error.message, port: PORT })
  console.error(`story-loop board: could not listen on 127.0.0.1:${PORT} (${error.message}); pass --port <n>`)
  process.exit(1)
}).on('listening', () => {
  if (EXPORT) return exportPage().then(() => process.exit(0), error => { console.error(`story-loop board: export failed: ${error.message}`); process.exit(1) })
  record(ROOT, 'board.start', { port: PORT })
  // Where loop.mjs and the Stop hook read the address from, so the human is always told it.
  if (!SCRIPTED) try { mkdirSync(P.dir, { recursive: true }); writeFileSync(join(P.dir, 'board.json'), JSON.stringify({ url: `http://127.0.0.1:${PORT}`, port: PORT, pid: process.pid, root: ROOT }) + '\n') } catch {}
  console.log(`story-loop board: http://127.0.0.1:${PORT}${DEMO ? ' (demo)' : REPLAY ? ` (replay of ${REPLAY}: ${REC.events.length} events from the ${REC.from})` : ` · ${ROOT}`}`)
  if (!SCRIPTED && !existsSync(P.active)) console.log('no active run yet; the board fills in once loop.mjs init has run')
  if (OPEN_AFTER !== null) setTimeout(() => {
    if (connected) return
    const url = `http://127.0.0.1:${PORT}`
    execFile(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], error => {
      record(ROOT, 'board.open', { outcome: error ? 'failed' : 'opened', reason: error?.message ?? 'no page connected', url })
      console.log(error ? `story-loop board: could not open ${url} (${error.message}); open it by hand` : `story-loop board: no page connected, opened ${url}`)
    })
  }, OPEN_AFTER * 1000)
}).listen(PORT, '127.0.0.1')

// ---- export: the board as one file ----------------------------------------------------
// The page asks this server, as a browser would; the answers are written into the page with a
// small shim that serves them back (GET only), so the same page renders with no server behind it.
async function exportPage() {
  const base = `http://127.0.0.1:${PORT}`
  const page = await (await fetch(`${base}/`)).text()
  const token = page.match(/name="board-token" content="(\w+)"/)?.[1]
  const events = await fetch(`${base}/events`)
  const reader = events.body.getReader()
  let text = ''
  while (!text.includes('\n\n')) { const { value, done } = await reader.read(); if (done) break; text += new TextDecoder().decode(value) }
  reader.cancel().catch(() => {})
  const snapshot = JSON.parse(text.split('\n').find(l => l.startsWith('data: ')).slice(6))
  if (!snapshot.run) throw new Error('no run to export here')
  const routes = {}
  for (const path of ['/api/walkthrough', '/api/signoff', '/api/learned', '/api/usage']) {
    const res = await fetch(`${base}${path}`)
    if (res.ok) routes[path] = await res.text()
  }
  const images = {}
  const wanted = new Set(JSON.stringify([snapshot, routes]).match(/\/evidence\/[^"\\]+/g) ?? [])
  for (const src of wanted) {
    const res = await fetch(`${base}${src}`)
    if (res.ok) images[src] = `data:${res.headers.get('content-type')};base64,${Buffer.from(await res.arrayBuffer()).toString('base64')}`
  }
  const data = JSON.stringify({ snapshot: { ...snapshot, inbox: [], run: { ...snapshot.run, stale: [], gates: {} } }, routes, images, at: new Date().toISOString() }).replace(/</g, '\\u003c')
  const shim = `<script>window.STORY_LOOP_STATIC = ${data};
{ const S = window.STORY_LOOP_STATIC
  window.fetch = async (url, opts = {}) => (opts.method && opts.method !== 'GET') ? new Response('read-only export', { status: 403 })
    : String(url) in S.routes ? new Response(S.routes[String(url)], { status: 200, headers: { 'content-type': 'application/json' } }) : new Response('not in this export', { status: 404 })
  window.EventSource = class { constructor() { setTimeout(() => { this.onopen?.(); this.onmessage?.({ data: JSON.stringify(S.snapshot) }) }, 0) } close() {} }
  const swap = img => { const d = S.images[img.getAttribute('src')]; if (d) img.src = d }
  new MutationObserver(list => { for (const m of list) for (const n of [m.target, ...m.addedNodes]) if (n.querySelectorAll) { if (n.tagName === 'IMG') swap(n); n.querySelectorAll('img[src^="/evidence/"]').forEach(swap) } })
    .observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['src'] })
  document.addEventListener('DOMContentLoaded', () => document.body.classList.add('static-export'))
}</script>
<style>body.static-export .notes, body.static-export .answer, body.static-export #notify, body.static-export .conn, body.static-export .top-btn#open-log { display: none !important; }</style>`
  // The fonts go into the file too: one page that needs no server and asks nothing of the outside.
  const fonts = (_, name) => { const font = fontFile(name); return font ? `url(data:font/woff2;base64,${font.toString('base64')})` : `url(/fonts/${name})` }
  const html = page.replace(`<meta name="board-token" content="${token}">`, '').replace(/url\(\/fonts\/([a-z0-9-]+\.woff2)\)/g, fonts).replace('</head>', () => `${shim}\n</head>`)
  writeFileSync(EXPORT, html)
  console.log(`story-loop board: exported ${snapshot.run.story} to ${EXPORT} (${Math.round(html.length / 1024)} KB, ${Object.keys(images).length} pictures)`)
}

// ---- demo: a scripted run, so the page can be seen and designed without a story

const DEMO_CHANGES = [
  { file: 'app/controllers/reading_lists_controller.rb', added: 42, removed: 3 },
  { file: 'app/queries/reading_lists/overview_query.rb', added: 61, removed: 0 },
  { file: 'app/views/reading_lists/index.html.haml', added: 38, removed: 12 },
  { file: 'app/helpers/sidebar_helper.rb', added: 9, removed: 14 },
  { file: 'spec/requests/reading_lists_spec.rb', added: 88, removed: 0 },
]
const DEMO_DIFF = `--- a/app/helpers/sidebar_helper.rb\n+++ b/app/helpers/sidebar_helper.rb\n@@ -12,9 +12,7 @@ module SidebarHelper\n   def genre_links(shelf)\n-    shelf.genres.map do |genre|\n-      Genre.find(genre.id)\n-    end\n+    @genre_links ||= {}\n+    @genre_links[shelf.id] ||= shelf.genres.to_a\n   end\n`
const DEMO_ANSWER = `**What it does.** \`genre_links\` now loads a shelf's genres once per request and keeps them in a hash keyed by shelf id.\n\n**Why here.** The sidebar is rendered from several partials; the helper is the one place they all go through, so one memo covers every caller.\n\n**How it connects.** \`reading_lists/index.html.haml\` → \`SidebarHelper#genre_links\` → \`Shelf#genres\`.`
const DEMO_QUIZ = `1. Which object decides what the overview page lists?\n2. Why is the genres memo in the helper and not in the view?\n3. What does the request spec prove that the query spec cannot?\n4. What happens for a shelf with no genres?\n\n## Answers\n\n1. \`ReadingLists::OverviewQuery\`; the controller only passes params in.\n2. Several partials call it; the helper is the one place they share.\n3. That routing, auth and rendering are wired together.\n4. \`genre_links\` returns an empty array and the section is not rendered.`

// The demo's walkthrough, shaped as loop.mjs walkthrough accepts it, over these diffs.
const DEMO_DIFFS = {
  'app/controllers/reading_lists_controller.rb': `--- a/app/controllers/reading_lists_controller.rb\n+++ b/app/controllers/reading_lists_controller.rb\n@@ -4,7 +4,9 @@ class ReadingListsController < ApplicationController\n   before_action :authenticate_reader!\n \n   def index\n-    @shelves = current_reader.shelves.order(:position)\n+    @shelves = ReadingLists::OverviewQuery.new(current_reader).call\n+    @selected = @shelves.find { |shelf| shelf.id == params[:shelf].to_i } || @shelves.first\n+    fresh_when etag: [@shelves.map(&:cache_key_with_version), @selected&.id]\n   end\n \n   private\n`,
  'app/queries/reading_lists/overview_query.rb': `--- /dev/null\n+++ b/app/queries/reading_lists/overview_query.rb\n@@ -0,0 +1,16 @@\n+module ReadingLists\n+  # One query for the whole overview: each shelf with its count of active flows.\n+  class OverviewQuery\n+    def initialize(reader)\n+      @reader = reader\n+    end\n+\n+    def call\n+      @reader.shelves\n+        .left_joins(:flows)\n+        .group('shelves.id')\n+        .select('shelves.*, COUNT(flows.id) FILTER (WHERE flows.archived_at IS NULL) AS flows_count')\n+        .order(:position)\n+    end\n+  end\n+end\n`,
  'app/views/reading_lists/index.html.haml': `--- a/app/views/reading_lists/index.html.haml\n+++ b/app/views/reading_lists/index.html.haml\n@@ -1,4 +1,7 @@\n %h1= t('.title')\n-%ul.shelves\n-  - @shelves.each do |shelf|\n-    %li= link_to shelf.name, shelf\n+.tiles\n+  - @shelves.each do |shelf|\n+    = render 'tile', shelf: shelf, selected: shelf == @selected\n+- if @selected.flows_count.zero?\n+  = render 'empty_state', shelf: @selected\n+= render 'sidebar', shelf: @selected\n`,
  'app/helpers/sidebar_helper.rb': DEMO_DIFF,
  'spec/requests/reading_lists_spec.rb': `--- /dev/null\n+++ b/spec/requests/reading_lists_spec.rb\n@@ -0,0 +1,9 @@\n+RSpec.describe 'Reading lists overview' do\n+  let(:reader) { create(:reader, :with_shelves, shelves: 5) }\n+  before { sign_in reader }\n+\n+  it 'shows one tile per shelf in three queries' do\n+    expect { get reading_lists_path }.to make_database_queries(count: 3)\n+    expect(response.body).to include(*reader.shelves.map(&:name))\n+  end\n+end\n`,
}
const DEMO_MUTANTS = {
  outcomes: {
    'app/controllers/reading_lists_controller.rb:7:a1b2c3': 'killed',
    'app/controllers/reading_lists_controller.rb:8:d4e5f6': 'survived',
    'app/controllers/reading_lists_controller.rb:9:a7b8c9': 'killed',
    'app/queries/reading_lists/overview_query.rb:12:d1e2f3': 'killed',
    'app/queries/reading_lists/overview_query.rb:13:a4b5c6': 'killed',
    'app/helpers/sidebar_helper.rb:14:d7e8f9': 'killed',
  },
  dispositions: { 'app/controllers/reading_lists_controller.rb:8:d4e5f6': 'Opening the page without ?shelf is covered by browser check 1-desktop, not by a spec.' },
}
// The demo's map: as planned on the sign-off page, and as built (the helper was not in the plan).
const DEMO_FILES = { ctrl: 'app/controllers/reading_lists_controller.rb', query: 'app/queries/reading_lists/overview_query.rb', view: 'app/views/reading_lists/index.html.haml', helper: 'app/helpers/sidebar_helper.rb' }
const demoMap = built => ({
  lead: 'The overview asks one new query object for every shelf with its flow count; the controller picks the selected shelf and the view renders tiles, the empty state and the sidebar.',
  layers: ['Browser', 'Entry points', 'Domain and views', 'Data'],
  nodes: [
    { id: 'browser', name: 'Reader’s browser', kind: 'Client', layer: 0, state: 'existing', what: 'Opens the overview and picks a shelf.', why: 'Nothing changes here: the page is server-rendered.' },
    { id: 'ctrl', name: 'ReadingListsController', kind: 'Controller', layer: 1, state: 'changed', files: [DEMO_FILES.ctrl], what: 'Asks the query for the shelves, picks the selected one, answers 304 when nothing changed.', why: 'The existing index action; no new route.',
      pattern: { id: 'http-caching', why: 'The overview is opened many times a day and changes rarely.', cost: 'Genres are not in the fingerprint, so a renamed genre shows late.' } },
    { id: 'query', name: 'OverviewQuery', kind: 'Query object', layer: 2, state: 'new', files: [DEMO_FILES.query], what: 'Loads every shelf of the reader with its count of active flows, in one SQL query.', why: 'The page needs two tables at once; pages like that have their query in app/queries.',
      pattern: { id: 'query-object', why: 'Shelves and flows are joined and counted; a scope on Shelf would hide that.', cost: 'The view relies on flows_count, a column only this query adds.' },
      precedent: { file: 'app/queries/catalog/search_query.rb', text: 'Same shape: initialize with the reader, one call method, returns a relation.' },
      practices: [{ id: 'eager-loading', state: 'follows', how: 'The flow count comes from the same query as the shelves; nothing is counted per shelf.' },
        ...(built ? [{ id: 'bounded-lists', state: 'breaks', how: 'The query returns every shelf of the reader with no limit. Accepted: a reader has a few dozen at most.' }] : [])] },
    { id: 'view', name: 'index.html.haml', kind: 'View', layer: 2, state: 'changed', files: [DEMO_FILES.view], what: 'Renders one tile per shelf, the empty state and the sidebar.', why: 'The overview already rendered here; only its markup changes.' },
    { id: 'helper', name: 'SidebarHelper', kind: 'Helper', layer: 2, state: built ? 'changed' : 'existing', files: built ? [DEMO_FILES.helper] : [], what: built ? 'Loads a shelf’s genres once per request instead of once per link.' : 'Builds the genre links of the sidebar.', why: 'Every sidebar partial goes through this helper.',
      ...(built ? { pattern: { id: 'memoization', why: 'Several partials ask for the same shelf’s genres within one request.', cost: 'The list is fixed at first use for the rest of the request.' } } : {}) },
    { id: 'shelves', name: 'shelves · flows', kind: 'Tables', layer: 3, state: 'existing', what: 'Hold the shelves and their flows.', why: 'No schema change: the count is computed, not stored.' },
    { id: 'genres', name: 'genres', kind: 'Table', layer: 3, state: 'existing', what: 'Holds the genres of each shelf.', why: 'Read only.' },
  ],
  edges: [
    { id: 'open', from: 'browser', to: 'ctrl', label: 'GET /reading-lists', state: 'existing' },
    { id: 'load', from: 'ctrl', to: 'query', label: 'OverviewQuery#call', state: 'new', at: `${DEMO_FILES.ctrl}:7` },
    { id: 'sql', from: 'query', to: 'shelves', label: '1 query, with counts', state: 'new', at: `${DEMO_FILES.query}:9` },
    { id: 'render', from: 'ctrl', to: 'view', label: 'render', state: 'existing' },
    { id: 'links', from: 'view', to: 'helper', label: 'genre_links', state: 'existing' },
    { id: 'genres', from: 'helper', to: 'genres', label: built ? 'once per shelf' : 'shelf.genres', state: built ? 'changed' : 'existing', ...(built ? { at: `${DEMO_FILES.helper}:13` } : {}) },
  ],
  flows: [
    { step: 1, title: 'A reader opens the overview', path: [
      { edge: 'open', text: 'The same URL as before; ?shelf names the selected shelf.' },
      { edge: 'load', text: 'The controller no longer builds the query itself: it asks the query object.' },
      { edge: 'sql', text: 'One query returns every shelf with its count of active flows, so there is no query per shelf.' },
      { edge: 'render', text: 'The view gets the shelves and the selected one and renders a tile each.' }] },
    { step: 2, title: 'The sidebar lists the shelf’s genres', path: [
      { edge: 'links', text: 'Several partials ask the helper for the selected shelf’s genres.' },
      { edge: 'genres', text: built ? 'The helper loads them once and keeps them for the rest of the request.' : 'The helper reads them from the shelf.' }] },
    { step: 3, title: 'A shelf without flows', path: [
      { edge: 'render', text: 'The view reads the count the query already loaded and renders the empty state; no extra query.' }] },
  ],
  ...(built ? {
    decisions: [{ title: 'Answer 304 when nothing changed', chose: 'HTTP caching with an ETag over the shelves and the selected shelf.', over: 'Rendering the page on every request.', why: 'The page is opened often and changes rarely; the ETag is three lines.', basis: 'risk' }],
    drift: [{ what: 'helper', why: 'The second review found genres loaded once per link (finding c1); the memo was added in the fix round.' }],
    gaps: [{ node: 'view', name: 'Empty state as its own partial', why: 'The view branches to a partial for the empty case; the catalog has the rule (every view has loading, empty and error) but no name for this shape.' }],
  } : {}),
})
const DEMO_SIGNOFF = {
  revision: 1, branch: 'feat/sc-12345-reading-list-overview', base: 'origin/main',
  goals: [
    { step: 1, text: 'A signed-in reader sees every shelf as a tile.', proof: 'browser check, desktop and mobile' },
    { step: 2, text: 'The sidebar lists the genres of the chosen shelf.', proof: 'browser check' },
    { step: 3, text: 'A shelf without flows shows the empty state.', proof: 'browser check' },
  ],
  lane: { lane: 'standard', why: 'A page and its query in existing structure; no schema change.', flag: false },
  risk: { blast_radius: 'low', behavior: 'medium', undo: 'low', evidence: 'low', sensitivity: 'low', novelty: 'medium', dependencies: 'low' },
  map: demoMap(false),
  decisions: [
    { title: 'Answer 304 when nothing changed', chose: 'HTTP caching with an ETag over the shelves and the selected shelf.', over: 'Rendering the page on every request.', why: 'The page is opened often and changes rarely.', then: 'A repeat visit costs one cheap query; the ETag must cover everything the page shows.', over_then: 'Nothing to keep in step, and every visit pays the full render.', advisor: 'The advisor would leave caching out of this story: nothing measures the page as slow yet.' },
    { title: 'Count flows in the query', chose: 'A computed flows_count in the overview query.', over: 'A counter column on shelves.', why: 'No migration and nothing to keep in sync; the count is one join.', then: 'The overview query grows by one join; nothing to undo later.', over_then: 'A migration and a backfill now, and every write to flows keeps the counter right.' },
  ],
  out: ['Archived flows stay out of the count and are not shown.', 'No link from the empty state to the catalogue.', 'The sidebar’s layout does not change.'],
  assumptions: ['A reader has at most a few dozen shelves, so the page is not paginated.'],
  setup: [
    { label: 'Repository', value: 'acme/bookshelf', same: true },
    { label: 'Browser for verify', value: 'Chrome', same: true },
    { label: 'Where verify tests', value: 'A local server from this checkout, http://127.0.0.1:3001', same: true },
    { label: 'Test data', value: 'bin/rails runner script/seed_reading_lists.rb before the verifier starts' },
    { label: 'Second reviewer', value: 'Codex', same: true },
    { label: 'Browser evidence', value: 'Attached to the PR', same: true },
  ],
}
const DEMO_WALKTHROUGH = {
  tree: 'demo', commit: 'demo', map: demoMap(true),
  summary: [
    { label: 'Goal', text: 'A signed-in reader sees every shelf as a tile, picks one, and sees its genres, or an empty state when it has no flows.' },
    { label: 'How', text: 'One query object loads every shelf with its count of active flows. The controller picks the selected shelf; the view renders tiles and the sidebar.' },
    { label: 'Proven by', text: '4 of 4 browser checks and a request spec that counts database queries.', basis: 'proven', evidence: 'verify: 1-desktop, 1-mobile, 2-genres, 3-empty · spec/requests/reading_lists_spec.rb:6' },
    { label: 'Hard decision', text: 'The page answers 304 when nothing changed (HTTP caching with an etag).', basis: 'risk' },
    { label: 'Guard left behind', text: 'The request spec fails if the page needs more than three queries for five shelves.', basis: 'proven', evidence: 'spec/requests/reading_lists_spec.rb:6' },
    { label: 'Side effect to expect', text: 'A renamed genre can show its old name until a shelf changes, because genres are not in the etag.', basis: 'claim' },
  ],
  chapters: [
    { step: 1, title: 'A reader sees every shelf as a tile', lead: 'The page used to list shelf names. It now loads all shelves with their flow counts in one query and renders one tile each.', changes: [
      { file: 'app/queries/reading_lists/overview_query.rb', what: 'A new query object: every shelf of the reader, with how many active flows it has, in one SQL query.', notes: [
        { lines: [1, 6], text: 'A query object, the pattern app/queries already uses for pages that need more than one table.', basis: 'claim' },
        { lines: [8, 13], text: 'Counts only active flows inside the same query, so the page never asks the database once per shelf.', basis: 'proven', evidence: 'spec/requests/reading_lists_spec.rb:6 expects 3 queries for 5 shelves; mutants on lines 12 and 13 are killed' },
      ] },
      { file: 'app/controllers/reading_lists_controller.rb', what: 'The overview asks the query object for the shelves and picks the selected one from the URL.', notes: [
        { lines: [7, 7], text: 'The controller no longer builds the query itself.', basis: 'proven', evidence: 'browser checks 1-desktop and 1-mobile: five tiles' },
        { lines: [8, 8], text: 'Falls back to the first shelf when ?shelf is missing or unknown. A mutant survived here: picking the last shelf passes every spec.', basis: 'risk', evidence: 'accepted: browser check 1-desktop opens the page without ?shelf' },
        { lines: [9, 9], text: 'HTTP caching: the browser gets a 304 when no shelf changed. Genres are not part of the etag.', basis: 'risk' },
      ] },
      { file: 'app/views/reading_lists/index.html.haml', what: 'The list of names becomes a grid of tiles, and the sidebar shows the selected shelf.', notes: [
        { lines: [2, 4], text: 'One tile per shelf; the selected one is marked.', basis: 'proven', evidence: 'browser checks 1-desktop, 1-mobile' },
      ] },
    ] },
    { step: 2, title: 'The sidebar lists the chosen shelf’s genres', lead: 'The second review found genres loaded once per link. They now load once per shelf and request.', changes: [
      { file: 'app/helpers/sidebar_helper.rb', what: 'Genres are kept per shelf for the rest of the request instead of loaded again for every link.', notes: [
        { lines: [13, 14], text: 'Memoised by shelf id, so several partials share one load.', basis: 'proven', evidence: 'fixes finding c1 (codex); mutant on line 14 killed; browser check 2-genres' },
      ] },
    ] },
    { step: 3, title: 'A shelf without flows shows the empty state', changes: [
      { file: 'app/views/reading_lists/index.html.haml', what: 'When the selected shelf has no active flows, the empty state renders instead of an empty grid.', notes: [
        { lines: [5, 6], text: 'Reads the flow count the query already loaded; no extra query.', basis: 'proven', evidence: 'browser check 3-empty' },
      ] },
    ] },
  ],
  tests: [{ file: 'spec/requests/reading_lists_spec.rb', proves: 'The overview renders every shelf and needs exactly three database queries for five shelves.' }],
  gaps: [
    { where: 'reading_lists_controller.rb:8', text: 'Opening the page without ?shelf is only checked in the browser; a mutant survived here.' },
    { where: 'reading_lists_controller.rb:9', text: 'No test checks the 304 answer.' },
  ],
}

// The learning loop in the demo: what earlier runs taught, and what this run's retro adds.
const DEMO_LESSONS = [
  { id: 'l1', pattern: 'n-plus-one-in-helper', from: ['c1'], check: 'test', proposal: 'a request spec that counts queries for every page with a sidebar, in the spec template for index pages' },
  { id: 'l2', pattern: 'etag-misses-dependency', from: ['back:1'], check: 'review', proposal: 'a review angle: every fresh_when names everything the page renders' },
]
const DEMO_LEDGER = [
  { run: 'r-101', story: 'sc-11980', lessons: [{ pattern: 'n-plus-one-in-helper', check: 'test', proposal: 'a request spec that counts queries' }, { pattern: 'missing-empty-state', check: 'test', proposal: 'request spec for a list with no rows' }] },
  { run: 'r-102', story: 'sc-12077', lessons: [{ pattern: 'missing-empty-state', check: 'test', proposal: 'request spec for a list with no rows' }] },
  { run: 'r-103', story: 'sc-12210', lessons: [{ pattern: 'missing-locale-key', check: 'lint', proposal: 'i18n-tasks missing in CI' }] },
]
// Tokens as ledger.mjs usage() reports them, for the demo's usage popup.
const DEMO_USAGE = {
  messages: 412,
  by_stage: {
    contract: { input: 42000, cache_write: 180000, cache_read: 2100000, output: 38000 },
    build: { input: 61000, cache_write: 420000, cache_read: 6800000, output: 145000 },
    quality: { input: 9000, cache_write: 40000, cache_read: 610000, output: 8000 },
    test_review: { input: 21000, cache_write: 90000, cache_read: 1500000, output: 26000 },
    verify: { input: 33000, cache_write: 150000, cache_read: 2400000, output: 31000 },
    second_review: { input: 18000, cache_write: 120000, cache_read: 900000, output: 22000 },
    report: { input: 12000, cache_write: 60000, cache_read: 700000, output: 19000 },
  },
  by_model: {
    'claude-opus-5-5': { input: 120000, cache_write: 700000, cache_read: 10800000, output: 190000 },
    'claude-sonnet-5-5': { input: 51000, cache_write: 250000, cache_read: 2900000, output: 70000 },
    'claude-haiku-5-5': { input: 9000, cache_write: 40000, cache_read: 510000, output: 9000 },
    'claude-fable-5-2': { input: 16000, cache_write: 70000, cache_read: 800000, output: 20000 },
  },
}
const DEMO_LOG = [
  ['run.start', null, null, 'accepted', null], ['transition', 'contract', 1, 'accepted', null], ['cli', 'contract', 1, 'accepted', 'checks set'],
  ['transition', 'build', 1, 'accepted', null], ['agent.start', 'build', 1, null, 'Overview query'], ['transition', 'quality', 1, 'rejected', 'build is not passed yet'],
  ['transition', 'quality', 1, 'accepted', null], ['mutate.baseline', 'test_review', 1, 'ok', null], ['review.recorded', 'second_review', 1, 'accepted', null],
  ['transition', 'second_review', 1, 'accepted', 'genres loaded per link'], ['board.explain', null, null, 'ok', null],
].map(([kind, stage, attempt, outcome, reason], i) => ({ v: 1, id: `demo-${i}`, ts: new Date(Date.UTC(2026, 10, 26, 9, 0, i * 37)).toISOString(), run: 'demo', story: 'sc-12345', stage, attempt, kind, outcome, reason, details: { step: i + 1 } }))

// The approved check list for the demo story; the results below report against these ids.
const DEMO_CHECKS = [
  { id: '1-desktop', step: 1, case: 'EN · desktop' },
  { id: '1-mobile', step: 1, case: 'EN · mobile' },
  { id: '2-genres', step: 2 },
  { id: '3-empty', step: 3 },
]
const DEMO_SHA = '3f9c2a7e5b1d4c08a6f2e9b3d7c1a5e8f0b4d2c6'
const DEMO_FIX = 'b71e0c4d9a2f6e3b8c5d1a7f4e0b9c2d6a3f8e15'

if (DEMO) {
  mkdirSync(dirname(P.active), { recursive: true })
  let run = { ...newRun('sc-12345'), title: 'Reading list overview', branch: 'feat/sc-12345-reading-list-overview', pr: 482, base: 'origin/main', repo: 'acme/bookshelf', story_url: 'https://app.shortcut.com/acme/story/12345', walkthrough: { tree: 'demo', commit: 'demo' }, signoff: { revision: 1 }, lane: { lane: 'standard', why: DEMO_SIGNOFF.lane.why, hard: DEMO_SIGNOFF.decisions.map(d => d.title), flag: false }, diagnostics: { enabled: true } }
  save(ROOT, run)
  // Every move renews the demo conductor's lease, as the real hooks do.
  const step = (verb, stage, arg, reason) => {
    run = move(run, verb, stage, arg, reason)
    run.owner = { session: 'demo-session', since: run.owner?.since ?? new Date().toISOString(), heartbeat: Date.now() }
    save(ROOT, run); emit(ROOT, { kind: 'stage', stage, verb, to: arg, text: reason })
  }
  const put = patch => { run = { ...run, ...patch }; save(ROOT, run) }
  const tool = (agent, toolName, file, text) => emit(ROOT, { kind: 'tool', agent, agent_id: agent, tool: toolName, file, text })
  const note = text => emit(ROOT, { kind: 'note', text })
  const STOP = 'stop gate: the conductor stopped 4 times without moving "test_review"; resume with loop.mjs start test_review'
  const script = [
    () => step('start', 'contract'),
    () => { put({ checks: DEMO_CHECKS }); note('check list set: 4 checks (revision 1)') },
    () => step('pass', 'contract', undefined, 'signed off · 4 checks'),
    () => { step('start', 'build'); put({ tasks: [
      { title: 'Overview query', tier: 'opus', status: 'running' },
      { title: 'Entry page view', tier: 'sonnet', status: 'running' },
      { title: 'Sidebar genres memo', tier: 'haiku', status: 'pending' }] }) },
    () => { emit(ROOT, { kind: 'agent', phase: 'start', agent: 'story-loop:worker-opus', agent_id: 'a1', text: 'Overview query' }); tool('a1', 'Edit', DEMO_CHANGES[1].file) },
    () => { emit(ROOT, { kind: 'agent', phase: 'start', agent: 'story-loop:worker-sonnet', agent_id: 'a2', text: 'Entry page view' }); tool('a2', 'Read', DEMO_CHANGES[2].file) },
    () => tool('a1', 'Bash', undefined, 'bundle exec rspec spec/queries/reading_lists'),
    () => { tool('a2', 'Edit', DEMO_CHANGES[2].file); emit(ROOT, { kind: 'agent', phase: 'stop', agent: 'story-loop:worker-opus', agent_id: 'a1' }) },
    () => { emit(ROOT, { kind: 'agent', phase: 'stop', agent: 'story-loop:worker-sonnet', agent_id: 'a2' }); put({ tasks: run.tasks.map(t => ({ ...t, status: 'accepted' })) }); step('pass', 'build') },
    () => { step('start', 'quality'); tool('conductor', 'Bash', undefined, 'node quality.mjs --lint "bundle exec rubocop app spec"') },
    () => step('pass', 'quality', undefined, 'lint clean · no signals'),
    () => { step('start', 'second_review'); step('start', 'test_review') },
    () => { put({ evidence: { mutants: { killed: 14, total: 15 } } }); step('pass', 'test_review', undefined, '14 of 15 mutants killed') },
    () => step('start', 'verify'),
    // The verifier reports as it goes: three of four checks first, the last one a beat later.
    () => { demoResults(3); put({ browser: 'chrome' }) },
    () => { demoResults(4); put({ evidence: { ...run.evidence, test_steps: { passed: 3, total: 3 }, screenshots: 4 } }); step('pass', 'verify', undefined, '4 of 4 checks') },
    () => { put({ reviewer: 'codex' }); note('Codex review is back: 3 findings') },
    () => put({ findings: [
      { id: 'c1', source: 'codex', severity: 'major', file: DEMO_CHANGES[3].file, text: 'Genres are loaded once per link, not once per shelf.', verdict: 'open' },
      { id: 'c2', source: 'codex', severity: 'minor', file: DEMO_CHANGES[1].file, text: 'Query ignores archived flows.', verdict: 'rejected', note: 'Out of scope per PR description.' },
      { id: 'c3', source: 'codex', severity: 'question', file: DEMO_CHANGES[2].file, text: 'Should the empty state link to the catalogue?', verdict: 'parked', note: 'Design decision.' }] }),
    () => { put({ findings: run.findings.map(f => f.id === 'c1' ? { ...f, verdict: 'fix_requested' } : f) }); step('back', 'second_review', 'build', 'genres loaded per link') },
    () => { step('start', 'build'); emit(ROOT, { kind: 'agent', phase: 'start', agent: 'story-loop:worker-opus', agent_id: 'a3', text: 'Fix genre link query' }); tool('a3', 'Edit', DEMO_CHANGES[3].file) },
    // The fix is a new commit: the earlier browser checks and review covered older code.
    () => {
      emit(ROOT, { kind: 'agent', phase: 'stop', agent: 'story-loop:worker-opus', agent_id: 'a3' })
      put({ findings: run.findings.map(f => f.id === 'c1' ? { ...f, verdict: 'fixed', commit: DEMO_FIX } : f), stale: ['verify', 'second_review'] })
      step('pass', 'build')
    },
    () => { step('start', 'quality'); step('pass', 'quality', undefined, 'lint clean · no signals') },
    () => { step('start', 'second_review'); step('start', 'test_review'); put({ stale: ['verify'] }) },
    // The session stops without moving the stage; the stop gate blocks it until someone restarts it.
    () => { emit(ROOT, { kind: 'session', phase: 'idle' }); step('block', 'test_review', undefined, STOP) },
    () => { step('start', 'test_review', undefined, 'resumed after the stop gate'); tool('conductor', 'Bash', undefined, 'node mutate.mjs') },
    () => { put({ evidence: { mutants: { killed: 15, total: 15 } } }); step('pass', 'test_review', undefined, '15 of 15 mutants killed') },
    () => { step('start', 'verify'); put({ stale: [] }) },
    () => { demoResults(4); put({ evidence: { ...run.evidence, test_steps: { passed: 3, total: 3 }, screenshots: 4 } }); step('pass', 'verify', undefined, '4 of 4 checks') },
    () => note('Codex delta review is back: nothing new'),
    () => step('pass', 'second_review', undefined, '1 fixed · 1 rejected · 1 parked'),
    () => { step('start', 'push'); put({ pushed: { state: 'attempted', sha: DEMO_SHA, branch: run.branch } }) },
    () => { put({ pushed: { ...run.pushed, state: 'confirmed' } }); step('pass', 'push') },
    () => { step('start', 'report'); put({ ready: { sha: DEMO_SHA }, copilot: { state: 'requested', head: DEMO_SHA }, ci: { sha: DEMO_SHA, state: 'pending', checks: [{ name: 'rspec', bucket: 'pending' }, { name: 'eslint', bucket: 'pass' }] } }) },
    () => { put({ ci: { sha: DEMO_SHA, state: 'pass', checks: [{ name: 'rspec', bucket: 'pass' }, { name: 'eslint', bucket: 'pass' }] }, report: { state: 'confirmed', sha: DEMO_SHA, comment_id: 1 } }) },
    () => step('pass', 'report', undefined, 'report posted on PR 482 · Copilot and Anna asked'),
    () => { step('start', 'review'); put({ copilot: { state: 'reviewed', head: DEMO_SHA, review: { id: 9, commit: DEMO_SHA }, comments: { review: 9, ids: [] } }, human_review: { comments: { ids: [], pr_state: 'OPEN', decision: null } } }) },
    () => step('wait', 'review', 'reviewers', 'Anna to review'),
    () => { put({ human_review: { comments: { ids: [], pr_state: 'OPEN', decision: 'APPROVED' } } }); step('start', 'review'); step('pass', 'review', undefined, 'approved · Copilot had no comments') },
    () => step('start', 'retro'),
    () => { put({ lessons: DEMO_LESSONS }); step('pass', 'retro', undefined, '2 lessons') },
    () => emit(ROOT, { kind: 'session', phase: 'idle' }),
  ]
  // Stand-in screenshots: plain SVG frames, served only in demo mode.
  function demoResults(count) {
    mkdirSync(evidenceDir(ROOT, run), { recursive: true })
    const shot = (name, w, h, label) => {
      writeFileSync(join(evidenceDir(ROOT, run), name), `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="100%" height="100%" fill="#f4f2ee"/><rect x="0" y="0" width="100%" height="56" fill="#3b3a8f"/><rect x="24" y="88" width="${w * 0.5}" height="24" rx="4" fill="#c9c6bd"/><rect x="24" y="136" width="${w - 48}" height="${h * 0.3}" rx="8" fill="#e3e0d8"/><rect x="24" y="${h * 0.3 + 160}" width="${w - 48}" height="${h * 0.3}" rx="8" fill="#e3e0d8"/><text x="24" y="36" fill="#fff" font-family="sans-serif" font-size="18">${label}</text></svg>`)
      return name
    }
    const check = (id, step, text, kase, note, evidence) => ({ id, step, text, case: kase, verdict: 'pass', note, url: 'http://127.0.0.1:3001/reading-lists', browser: 'chrome', evidence })
    writeFileSync(resultsFile(ROOT, run), JSON.stringify({ request: 'demo', results: [
      check('1-desktop', 1, 'A signed-in reader sees the reading lists overview with one tile per shelf.', 'EN · desktop', 'Five tiles rendered, no console errors.', [shot('step1-desktop.svg', 1440, 900, 'Overview · desktop')]),
      check('1-mobile', 1, 'A signed-in reader sees the reading lists overview with one tile per shelf.', 'EN · mobile', 'Tiles stack in one column, no horizontal scroll.', [shot('step1-mobile.svg', 390, 844, 'Overview · mobile')]),
      check('2-genres', 2, 'The sidebar lists the genres of the chosen shelf.', undefined, 'Six genres listed for Classics.', [shot('step2.svg', 1440, 900, 'Sidebar genres')]),
      check('3-empty', 3, 'A shelf without flows shows the empty state.', undefined, 'Empty state shown for Poetry.', [shot('step3.svg', 1440, 900, 'Empty state')]),
    ].slice(0, count) }))
  }
  let i = 0
  const play = setInterval(() => { script[i++]?.(); if (i >= script.length) clearInterval(play) }, 1600)
}

// ---- replay: an ended run played back from its record, paced by the presenter

// How long the replay stays on one event at 1×: a stage move long enough to read its caption.
const PAUSE_MS = { stage: 2500, agent: 500 }
// What a stage leaves in its folder, copied into the scratch run once that stage has ended.
const FILES = [['results.json', 'verify'], ['evidence', 'verify'], ['walkthrough.json', 'report']]
let cursor = 0, playing = false, speed = 1, timer = null

const isMove = e => e?.kind === 'stage' && e.verb && e.stage
function replayState() {
  if (!REPLAY) return null
  const move = REC.events.slice(0, cursor).findLast(isMove)
  return {
    story: REPLAY, from: REC.from, at: cursor, total: REC.events.length, playing, speed,
    ts: REC.events[cursor - 1]?.ts ?? REC.run.started_at,
    stage: move?.stage ?? null, verb: move?.verb ?? null, to: move?.to ?? null, text: move?.text ?? null,
    verb_text: move ? VERBS[move.verb] ?? move.verb : null,
    explain: move ? EXPLAIN[move.stage] ?? null : 'The recorded run, played back from its record. Play runs it on its own; Next stage stops at each stage move.',
  }
}
// The scratch run as it stood after `cursor` events: state, feed and the files its ended stages left.
function writeState() {
  const { ended, ...run } = stateAt(REC.run, REC.events, cursor)
  // The lease stays fresh while the replay is open, so the crew reads as at work, not away.
  save(ROOT, { ...run, owner: { session: 'replay', since: REC.run.started_at, heartbeat: Date.now() + 864e5 } })
  for (const [name, stage] of FILES) {
    const from = join(REC.dir, name), to = join(runDir(ROOT, run), name)
    if (ended.includes(stage) && existsSync(from) && !existsSync(to)) cpSync(from, to, { recursive: true })
    if (!ended.includes(stage)) rmSync(to, { recursive: true, force: true })
  }
}
// Forward one event: the feed gets it as recorded; a stage move rewrites the state.
function step() {
  const e = REC.events[cursor++]
  appendFileSync(P.events, JSON.stringify(e) + '\n')
  if (isMove(e)) writeState()
  return e
}
// Any other position: the feed is written again from the start, and the pages reload.
function seek(at) {
  cursor = Math.max(0, Math.min(at, REC.events.length))
  writeFileSync(P.events, REC.events.slice(0, cursor).map(e => JSON.stringify(e) + '\n').join(''))
  writeState()
}
function schedule() {
  clearTimeout(timer)
  if (!playing) return
  if (cursor >= REC.events.length) { playing = false; return broadcast({ type: 'replay', replay: replayState() }) }
  const e = step()
  broadcast({ type: 'replay', replay: replayState() })
  timer = setTimeout(schedule, (PAUSE_MS[e.kind] ?? 120) / speed)
}
function control(action, rate) {
  if ([1, 2, 4, 8].includes(rate)) speed = rate
  if (action === 'play') { playing = true; schedule(); return true }
  if (action === 'pause') { playing = false; clearTimeout(timer) }
  // Next stage: everything up to and including the next stage move, then a stop on it.
  else if (action === 'next') { playing = false; clearTimeout(timer); while (cursor < REC.events.length && !isMove(step())); }
  // Back: to the stage move before the one the replay stands on.
  else if (action === 'back') {
    playing = false; clearTimeout(timer)
    const moves = REC.events.slice(0, cursor).flatMap((e, i) => isMove(e) ? [i + 1] : [])
    seek(moves.at(-2) ?? 0)
  }
  else if (action === 'restart') { playing = false; clearTimeout(timer); seek(0) }
  else if (action !== 'speed') return false
  broadcast({ type: 'replay', replay: replayState() })
  return true
}
if (REPLAY) { mkdirSync(dirname(P.active), { recursive: true }); seek(0) }
