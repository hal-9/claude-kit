#!/usr/bin/env node
// story-loop state machine. The graph (graph.json) is the only source of which
// moves exist; this script refuses every other move, and a stage passes only
// when its evidence checks out (passProblem). State lives in the target repo
// under .start-story/, which must be gitignored.
import {
  readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync, rmSync, renameSync, copyFileSync,
  statSync, realpathSync, openSync, readSync, closeSync, cpSync, symlinkSync, readdirSync,
} from 'node:fs'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bind, record, toggle, exportBundle, diagDir, readEvents, readManifest, scrub, sanitizeOutput } from './diag.mjs'
import { appendLedger, readLedger, summary as ledgerSummary, lessons as ledgerLessons, decisions as ledgerDecisions, ledgerFile, readHandled, markHandled, frictionCounts } from './ledger.mjs'
import { acquire } from './lease.mjs'
import { readDevloops, configReport } from './devloops.mjs'
import { reportDraft, SLOT } from './report-draft.mjs'
import { anglePlan, angleTrigger, anchorProblem, anchorDecides, globRegex } from './angles.mjs'

export const GRAPH = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'graph.json'), 'utf8'))
// Each stage's instructions are a file of their own, read when the stage starts (SKILL.md keeps what holds across stages).
export const stageFile = id => resolve(dirname(fileURLToPath(import.meta.url)), '..', 'stages', `${id}.md`)
export const SCHEMA = 5
export const LEASE_MS = 15 * 60_000
const DONE = new Set(['passed', 'skipped'])
const JSON_KEYS = new Set(['pr', 'tasks', 'findings', 'environment', 'required_checks', 'lane', 'lessons', 'acceptance', 'friction', 'cleanup'])
const PUT_KEYS = new Set(['acceptance', 'title', 'branch', 'pr', 'base', 'repo', 'tasks', 'findings', 'browser', 'environment', 'required_checks', 'lane', 'lessons', 'friction', 'cleanup', 'evidence_sharing', 'web_guidance', 'story_url'])
// Which stages may be skipped, and on whose word. Everything else needs only a reason.
const SKIP = {
  contract: 'never', build: 'never', second_review: 'never', push: 'never', report: 'never',
  // With nothing flagged the quality gate passes on its own, and a retro with nothing to learn records an empty list.
  quality: 'never', retro: 'never',
  // Copilot not answering is noted in the report, not a stop for the human.
  // The review waits on people; only the human ends it without them (no reviewer on this repo, reviewed elsewhere).
  verify: 'human', review: 'human',
}
// Stages whose evidence covers one exact code tree; a later change makes it stale.
export const FRESH = ['quality', 'test_review', 'verify', 'second_review']
// The gates publication, readiness, the report and the board ask about: the evidence stages,
// and build when the contract recorded a verification plan (its required checks ran on this code).
export const GATES = ['build', ...FRESH]

// A run starts from a Shortcut story (sc-123) or a GitHub issue (gh-123).
// Accepts SC-123, 123, gh-123, #123, and the URL of either.
export function storyId(input = '') {
  const text = String(input).trim().toLowerCase()
  const issue = text.match(/^(?:gh-|#)(\d+)$/)?.[1] ?? (issueRepo(text) && text.match(/\/issues\/(\d+)\/?$/)[1])
  if (issue) return `gh-${issue}`
  const story = text.match(/^(?:sc-)?(\d+)$/) ?? text.match(/shortcut\.com\/[^/]+\/story\/(\d+)/)
  if (story) return `sc-${story[1]}`
  return /^task-[a-z0-9][a-z0-9-]{0,47}$/.test(text) ? text : null
}
// A run can also start from the human's own words, with no ticket: "add a dark mode toggle"
// is task-add-a-dark-mode-toggle-<hash>. The same words give the same id, so init twice is one run.
export function taskId(input = '') {
  const text = String(input).trim()
  if (!/\s/.test(text) || /^https?:\/\//i.test(text)) return null
  // Words with no ASCII letter or digit in them ("修复 登录") keep only the hash.
  const slug = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/, '')
  return `task-${slug ? `${slug}-` : ''}${createHash('sha256').update(text).digest('hex').slice(0, 6)}`
}
// What a run starts from: words (anything with a space in it) are a task, even when they
// mention a ticket or its link; everything else is a story or issue id, or its URL.
const startId = input => /\s/.test(String(input).trim()) ? taskId(input) : storyId(input)
// owner/name of a GitHub issue URL or a git remote URL, lowercased; null for anything
// else. Parsed whole, never searched: the host must be github.com itself, the scheme,
// port and user one git uses for it, and the path exactly one owner/name. A URL that
// only contains "github.com/owner/name" somewhere (another host, a local path) is null.
const GH_HOST = 'github.com'
const OWNER = /^[a-z0-9](?:[a-z0-9-]{0,38})$/i
const NAME = /^[a-z0-9._-]{1,100}$/i
const repoPath = path => {
  const parts = String(path).replace(/\/$/, '').split('/')
  if (parts.length !== 2) return null
  const [owner, name] = [parts[0], parts[1].replace(/\.git$/i, '')]
  if (!OWNER.test(owner) || !NAME.test(name) || /^\.+$/.test(name)) return null
  return `${owner}/${name}`.toLowerCase()
}
const parsedUrl = text => { try { return new URL(text) } catch { return null } }
export function remoteRepo(url) {
  const text = String(url).trim()
  if (/[\s%\\]/.test(text)) return null
  // scp-like: git@github.com:owner/name(.git)
  const scp = text.match(/^git@github\.com:([^/].*)$/i)
  if (scp) return repoPath(scp[1])
  const u = parsedUrl(text)
  if (!u || u.hostname.toLowerCase() !== GH_HOST || u.search || u.hash || text.includes('#') || text.includes('?')) return null
  if (u.protocol === 'https:') return !u.port ? repoPath(u.pathname.slice(1)) : null
  if (u.protocol === 'ssh:') return u.username === 'git' && !u.password && !u.port ? repoPath(u.pathname.slice(1)) : null
  return null
}
export function issueRepo(input) {
  const text = String(input).trim()
  const u = /[\s%\\]/.test(text) ? null : parsedUrl(text)
  if (!u || u.protocol !== 'https:' || u.hostname.toLowerCase() !== GH_HOST || u.port || u.username || u.search || text.includes('?')) return null
  const m = u.pathname.match(/^\/([^/]+\/[^/]+)\/issues\/\d+\/?$/)
  return m ? repoPath(m[1]) : null
}
// A base is recorded as "main" or "origin/main"; both name the branch main.
export const baseName = base => String(base ?? '').replace(/^origin\//, '')
// The ref a diff is taken against: the remote branch when it exists. A local
// "main" lags origin/main, and diffing a branch cut from origin/main against it
// counts everyone else's commits as this change.
export function diffBase(git, base) {
  const remote = `origin/${baseName(base)}`
  try { git('rev-parse', '--verify', '--quiet', `${remote}^{commit}`); return remote } catch { return base }
}

export function newRun(story, now = new Date().toISOString()) {
  return {
    schema: SCHEMA, id: randomUUID().slice(0, 8), revision: 0, story, started_at: now, owner: null, stop_blocks: 0,
    stages: Object.fromEntries(GRAPH.stages.map(s => [s.id, { status: 'pending', rounds: 0, attempt: 1 }])),
    tasks: [], findings: [], evidence: {}, checks: null, history: [],
  }
}

// Old runs keep their data. A schema 1 run recorded no code tree, so nothing it
// passed counts as fresh evidence; a stage the graph gained since is pending, so
// the run stops there first. Schema 4 (0.21) binds evidence to the diff's merge base,
// to its operation claim and, for a review, to a structured artifact: evidence of an
// older schema keeps its history but nothing is invented for it, so the gate decision
// asks for the check to run again (gateProblem says which and why).
export function migrate(run) {
  if (run.schema === SCHEMA || !run.stages || typeof run.stages !== 'object') return run
  const { session, ...rest } = run
  const from = run.schema ?? 1
  return {
    ...rest, schema: SCHEMA, revision: run.revision ?? 0, migrated_from: from,
    owner: from < 2 ? (session ? { session, since: run.started_at, heartbeat: 0 } : null) : run.owner ?? null,
    stages: { ...Object.fromEntries(GRAPH.stages.map(s => [s.id, { status: 'pending', rounds: 0, attempt: 1 }])),
      ...Object.fromEntries(Object.entries(reviewStages(run.stages)).map(([id, s]) => [id, { attempt: 1, ...s }])) },
    checks: run.checks ?? null, history: run.history ?? [],
  }
}
// Before 0.30 the end of a run was copilot_review, fix_comments, report, retro and, after the run
// ended, human_review. They are one review stage now, after the report and before the one retro.
// A run that ended at its retro with the human review still open comes back with the review open
// and the retro to do again: the reviewers' comments are learned from at the end.
function reviewStages(stages) {
  const { copilot_review, fix_comments, human_review, ...rest } = stages
  if (!copilot_review && !fix_comments && !human_review) return stages
  const reviewed = DONE.has(human_review?.status)
  const review = { status: reviewed ? human_review.status : 'pending', rounds: human_review?.rounds ?? 0, attempt: human_review?.attempt ?? 1 }
  const retro = !reviewed && DONE.has(rest.retro?.status) ? { status: 'pending', rounds: rest.retro.rounds ?? 0, attempt: (rest.retro.attempt ?? 1) + 1 } : rest.retro
  return { ...rest, review, ...(retro ? { retro } : {}) }
}

const ids = () => GRAPH.stages.map(s => s.id)
const fail = message => { throw new Error(message) }
// The stages that run side by side (graph.json "parallel"): they read the same
// committed code and none needs another's result.
export const groupOf = stage => (GRAPH.parallel ?? []).find(g => g.includes(stage)) ?? [stage]

// The stage the loop must work on next: the first one that is not done.
export function current(run) {
  return ids().find(id => !DONE.has(run.stages[id].status)) ?? null
}
// Every stage that may be worked on now: the current one and the rest of its
// parallel group that is not done yet.
export function active(run) {
  const cur = current(run)
  return cur ? groupOf(cur).filter(id => !DONE.has(run.stages[id].status)) : []
}
// The stages that stop for the human: the contract, the report's open questions and the review.
export const HUMAN_STAGES = ['contract', 'report', 'review']

// One move. Returns the new run; throws with the reason when the graph forbids it.
// Evidence gates are separate (passProblem) so this stays pure.
export function move(run, verb, stage, arg, reason, now = new Date().toISOString()) {
  const next = structuredClone(run)
  const st = next.stages[stage] ?? fail(`unknown stage "${stage}" (stages: ${ids().join(', ')})`)
  const cur = current(next)
  const needReason = () => reason || fail(`"${verb}" needs a reason`)
  // A finished run can still be sent back from its last stage (a human note after the report).
  const mustBeCurrent = () => active(next).includes(stage) || (verb === 'back' && cur === null && stage === ids().at(-1)) ||
    fail(`"${stage}" is not the current stage; current is "${active(next).join('", "') || cur}"`)

  switch (verb) {
    case 'start':
      // A sibling of the running parallel group that already passed runs again by reopen (its evidence went stale).
      if (DONE.has(st.status) && groupOf(stage).includes(cur) && stage !== cur)
        fail(`"${stage}" already passed on this attempt; to run it again on the changed code: loop.mjs reopen ${stage} "<why>"`)
      mustBeCurrent()
      Object.assign(st, { status: 'running', started_at: now, reason: undefined, waiting_on: undefined, card: undefined })
      break
    case 'pass':
      st.status === 'running' || fail(`"${stage}" is ${st.status}, not running; start it first`)
      Object.assign(st, { status: 'passed', ended_at: now, reason })
      break
    case 'skip': {
      mustBeCurrent(); needReason()
      const policy = SKIP[stage] ?? 'reason'
      policy === 'never' && fail(`${stage} is never skipped; block it with the reason instead`)
      policy === 'human' && !/^human:/i.test(reason) &&
        fail(`${stage} is skipped only on the human's say-so: skip ${stage} "human: <their reason>". A missing tool is a wait, not a skip`)
      Object.assign(st, { status: 'skipped', ended_at: now, reason })
      break
    }
    case 'block':
      mustBeCurrent(); needReason()
      Object.assign(st, { status: 'blocked', reason })
      break
    case 'wait':
      mustBeCurrent(); needReason()
      // background: a command the conductor started in the background (a Codex review) and is idle for; its end wakes it.
      // reviewers: the PR waits on Copilot and the people asked to review it; the run may park meanwhile (loop.mjs park).
      ;['human', 'copilot', 'reviewers', 'background'].includes(arg) || fail('wait needs who: human | copilot | reviewers | background')
      arg === 'reviewers' && stage !== 'review' && fail('only the review waits on reviewers')
      // Between the contract and the human review the loop runs on: the advisor decides, open questions go into the report.
      arg === 'human' && !HUMAN_STAGES.includes(stage) && !/^critical:/i.test(reason) && !inEffect(next).length &&
        fail(`${stage} does not wait on the human. Decide with the advisor and go on: park a finding or a size question for the human review (the report lists it). ` +
          `Only what makes going on impossible or unsafe waits: wait ${stage} human "critical: <what>" (no browser reachable, the remote moved, a note that changes the contract)`)
      Object.assign(st, { status: 'waiting', waiting_on: arg, reason, card: undefined })
      // The sign-off version the human was asked about: the contract passes only on that one.
      if (stage === 'contract' && arg === 'human' && next.signoff?.revision) next.signoff.asked = next.signoff.revision
      break
    case 'back': {
      needReason(); mustBeCurrent()
      GRAPH.back.some(([from, to]) => from === stage && to === arg) ||
        fail(`no edge ${stage} -> ${arg} in the graph`)
      const target = next.stages[arg]
      // The cap stops the agent looping on its own; a human asking for a change is not a loop.
      // ponytail: "human:" is the agent's word that the human asked; no host primitive proves it.
      const byHuman = /^human:/i.test(reason)
      !byHuman && target.rounds >= GRAPH.maxRounds &&
        fail(`"${arg}" already went back ${GRAPH.maxRounds} times. Park what is still open for the human review and go on (a blocker: block ${stage} "<what>")`)
      const all = ids()
      for (const id of all.slice(all.indexOf(arg))) {
        const s = next.stages[id]
        next.stages[id] = { status: 'pending', rounds: s.rounds, attempt: (s.attempt ?? 1) + 1 }
      }
      // Evidence of the old attempt is history now: kept, never counted again.
      next.history = [...(next.history ?? []), { at: now, from: stage, to: arg, reason, evidence: next.evidence }]
      next.evidence = {}
      next.claims = {}
      if (!byHuman) next.stages[arg].rounds += 1
      next.stages[arg].reason = reason
      break
    }
    case 'reopen':
      // A finished sibling of the parallel group that is still running, whose evidence no
      // longer covers its inputs (tests committed since, a changed check list), runs again
      // without a round back to build. Not a round: nothing about the build changed.
      needReason()
      groupOf(stage).includes(cur) && stage !== cur || active(next).includes(stage) ||
        fail(`"${stage}" is not in the running parallel group; a stage outside it goes back to build`)
      DONE.has(st.status) || ['running', 'waiting', 'blocked'].includes(st.status) || fail(`"${stage}" is ${st.status}; nothing to reopen`)
      next.history = [...(next.history ?? []), { at: now, reopened: stage, attempt: st.attempt ?? 1, reason }]
      next.stages[stage] = { status: 'pending', rounds: st.rounds, attempt: (st.attempt ?? 1) + 1, reason }
      next.claims = Object.fromEntries(Object.entries(next.claims ?? {}).filter(([k]) => !k.startsWith(`${stage}:`)))
      if (stage === 'test_review' && next.evidence?.mutants) { const { mutants: _m, ...rest } = next.evidence; next.evidence = rest }
      break
    default:
      fail(unknownVerb(verb))
  }
  next.stop_blocks = 0
  return next
}

// A worker the hook saw start and never saw stop counts as running for this long;
// past it, a worker that died without a SubagentStop no longer holds the gate open.
export const WORKER_TTL_MS = 60 * 60_000
export const liveWorkers = (run, now = Date.now()) => Object.entries(run.live_workers ?? {}).filter(([, since]) => now - since < WORKER_TTL_MS).map(([id]) => id)

// The run's background helpers (mutate, copilot-wait, …) whose process still runs.
export const liveHelpers = run => Object.values(run.ops ?? {}).filter(o => alive(o.pid))

// What the Stop hook decides: null lets the session end, a string keeps it going.
// Workers or background helpers still running let it end: the conductor waits for
// their reports by being idle (their end wakes it), never by polling files.
export function stopReason(run, now = Date.now()) {
  const open = active(run).filter(id => !['waiting', 'blocked'].includes(run.stages[id].status))
  if (!open.length) return null
  if (liveWorkers(run, now).length || liveHelpers(run).length) return null
  const cur = open[0]
  const human = HUMAN_STAGES.includes(cur) ? 'human' : 'human "critical: <what>"'
  return `story-loop ${run.story}: stage "${cur}" is ${run.stages[cur].status}. Carry on with it, or record why it stops: ` +
    `loop.mjs wait ${cur} background "<what runs>" | loop.mjs wait ${cur} ${human} | loop.mjs block ${cur} "<reason>".`
}

// ---- steering ------------------------------------------------------------------------
// The human steers a running run from the board (or in chat) with directives the loop
// itself enforces, not a note an agent may overlook: "pause at the next safe point" and
// "hold before <stage>", undone by resume or withdraw. The safe point is a stage
// boundary: the step in progress finishes and may pass, but no stage starts (or is
// skipped) while a directive holds it. Each directive has an id from the run's own
// sequence and a log of what happened to it: queued, in effect, then released,
// withdrawn or rejected. Asking for one that is already active returns it (idempotent).
export const STEER_KINDS = ['pause', 'hold']
const OPEN = ['queued', 'in_effect']
export const steering = run => (run.steering?.list ?? []).filter(d => OPEN.includes(d.state))
export const inEffect = run => steering(run).filter(d => d.state === 'in_effect')
export const steerLabel = d => d.kind === 'pause' ? 'pause at the next safe point' : `hold before ${d.stage}`
const logged = (d, state, why, at) => ({ ...d, state, ...(why ? { why } : {}), log: [...(d.log ?? []), { at, state, ...(why ? { why } : {}) }] })
// The directives that keep `stage` from starting now.
export const holds = (run, stage) => steering(run).filter(d => d.kind === 'pause' || d.stage === stage)
// Already at a safe point: no stage is running, and (for a hold) the held stage is the next to start.
const safeNow = (run, d) => !active(run).some(id => run.stages[id].status === 'running') && (d.kind === 'pause' || active(run).includes(d.stage))

// A new directive. Returns the run and the directive with its result: queued, in_effect,
// same (that directive was already active) or rejected (with why; kept in the history too).
export function addDirective(run, { kind, stage }, by = 'board', at = new Date().toISOString()) {
  STEER_KINDS.includes(kind) || fail(`unknown directive "${kind}" (${STEER_KINDS.join(' | ')}; resume and withdraw undo one)`)
  const same = steering(run).find(d => d.kind === kind && (kind === 'pause' || d.stage === stage))
  if (same) return { run, directive: same, result: 'same' }
  const seq = (run.steering?.seq ?? 0) + 1
  let d = { id: `s${seq}`, kind, ...(kind === 'hold' ? { stage } : {}), by, at, log: [] }
  const why = current(run) === null ? 'the run has no stage left to start'
    : kind === 'hold' && !ids().includes(stage) ? `unknown stage "${stage}" (stages: ${ids().join(', ')})`
    : kind === 'hold' && (DONE.has(run.stages[stage].status) || run.stages[stage].status === 'running') ? `${stage} is already ${run.stages[stage].status}; hold a stage that has not started`
    : null
  d = why ? logged(d, 'rejected', why, at) : logged(d, safeNow(run, d) ? 'in_effect' : 'queued', null, at)
  return { run: { ...run, steering: { seq, list: [...(run.steering?.list ?? []), d] } }, directive: d, result: d.state }
}
// Ends directives: resume releases every one in effect; withdraw ends the one named, in effect or queued.
export function endDirectives(run, { id = null } = {}, at = new Date().toISOString()) {
  const list = run.steering?.list ?? []
  const target = id ? list.find(d => d.id === id) ?? fail(`no directive "${id}"`) : null
  if (target && !OPEN.includes(target.state)) return { run, ended: [] }
  const ending = target ? [target] : inEffect(run)
  const state = id ? 'withdrawn' : 'released'
  const next = list.map(d => ending.includes(d) ? logged(d, state, null, at) : d)
  return { run: { ...run, steering: { ...run.steering, list: next } }, ended: next.filter(d => ending.some(e => e.id === d.id)) }
}
// The directives that hold `stage` take effect now; the run keeps a record of when.
export function takeEffect(run, held, at = new Date().toISOString()) {
  const list = (run.steering?.list ?? []).map(d => held.some(h => h.id === d.id) && d.state === 'queued' ? logged(d, 'in_effect', null, at) : d)
  return { ...run, steering: { ...run.steering, list } }
}
// One steering step for the active run, recorded and announced: what the board and `loop.mjs steer` call.
export function steer(root, { kind, stage, id }, by = 'board') {
  let out
  const next = update(root, r => {
    if (kind === 'resume' || kind === 'withdraw') { const e = endDirectives(r, { id: kind === 'withdraw' ? id ?? fail('withdraw names the directive (s1, s2, …)') : null }); out = { ended: e.ended }; return e.run }
    const a = addDirective(r, { kind, stage }, by); out = { directive: a.directive, result: a.result }
    return a.result === 'same' ? undefined : a.run
  })
  const run = next ?? load(root)
  if (out.directive) {
    const d = out.directive
    emit(root, { kind: 'steer', id: d.id, state: d.state, text: `Steering ${d.id}, ${steerLabel(d)}: ${out.result === 'same' ? 'already asked' : d.state.replace('_', ' ')}${d.why ? ` (${d.why})` : ''}` })
    record(root, 'steer', { directive: d.id, directive_kind: d.kind, stage: d.stage, outcome: out.result, reason: d.why })
  }
  for (const d of out.ended ?? []) {
    emit(root, { kind: 'steer', id: d.id, state: d.state, text: `Steering ${d.id}, ${steerLabel(d)}: ${d.state}` })
    record(root, 'steer', { directive: d.id, directive_kind: d.kind, stage: d.stage, outcome: d.state })
  }
  // A release wakes a conductor waiting on the human (loop.mjs await-human hands it this note).
  const released = (out.ended ?? []).filter(d => d.log.some(l => l.state === 'in_effect'))
  if (released.length) addNote(root, { kind: 'steer', text: `The human ${kind === 'resume' ? 'resumed the run' : `withdrew ${released[0].id}`} from the board (${released.map(d => `${d.id} ${steerLabel(d)}`).join(', ')}). ` +
    `Go on where you stopped: start ${current(run) ?? 'the next stage'}.${steering(run).length ? ` Still active: ${steering(run).map(d => `${d.id} ${steerLabel(d)} (${d.state.replace('_', ' ')})`).join(', ')}.` : ''}` })
  return { ...out, run }
}

// ---- the board's address ---------------------------------------------------------
// The human must always know where to look, and that cannot rest on an agent remembering
// to say so. The board writes its address to .start-story/board.json when it listens;
// this script reads it back into every status, starts the board itself when none runs
// (at init, at a follow-up and whenever a stage starts waiting on the human), and the
// Stop hook shows the address to the human directly when a stage waits on them.
const boardFile = root => join(root, '.start-story', 'board.json')
export function boardUrl(root) {
  try { const b = JSON.parse(readFileSync(boardFile(root), 'utf8')); return alive(b.pid) && typeof b.url === 'string' ? b.url : null } catch { return null }
}
// The running board's address, starting one when there is none. It opens the browser
// itself when no page connects. STORY_LOOP_NO_BOARD (the tests) leaves it alone.
export function ensureBoard(root, { wait = 15_000 } = {}) {
  const url = boardUrl(root)
  if (url || process.env.STORY_LOOP_NO_BOARD) return url
  rmSync(boardFile(root), { force: true })
  const server = join(dirname(fileURLToPath(import.meta.url)), '..', 'board', 'server.mjs')
  spawn(process.execPath, [server, '--root', root, ...(process.env.STORY_LOOP_BOARD_ARGS ?? '').split(' ').filter(Boolean)], { cwd: root, detached: true, stdio: 'ignore' }).unref()
  for (const end = Date.now() + wait; Date.now() < end; sleep(100)) { const now = boardUrl(root); if (now) return now }
  return null
}
// What the human is told. The agent repeats the last line; the Stop hook shows it whether or not the agent does.
export const boardLine = (url, needs) => url ? `${needs ? 'Needs you on the board' : 'Follow the run on the board'}: ${url}` : null

// ---- ownership ----------------------------------------------------------------
// One conductor session owns a run. Its hook calls renew a lease; a lease nobody
// renewed for LEASE_MS is expired and may be taken by `loop.mjs acquire`.

export function ownerState(run, session, now = Date.now()) {
  const owner = run.owner
  if (!owner?.session) return 'unowned'
  if (owner.session === session) return 'ours'
  return now - (owner.heartbeat ?? 0) > LEASE_MS ? 'expired' : 'live'
}

// ---- files -----------------------------------------------------------------

export function findRoot(from = process.cwd()) {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.start-story', 'active.json'))) return dir
    // A checkout's own root ends the search: a worktree nested inside the run's checkout is other work.
    if (dir === dirname(dir) || existsSync(join(dir, '.git'))) return null
  }
}
export const paths = root => ({
  dir: join(root, '.start-story'),
  active: join(root, '.start-story', 'active.json'),
  prev: join(root, '.start-story', 'active.prev.json'),
  events: join(root, '.start-story', 'events.jsonl'),
  lock: join(root, '.start-story', '.lock'),
})
export const runDir = (root, run) => join(root, '.start-story', run.story)
// What names one run: two runs of the same story are different runs.
export const runKey = run => run.id ?? run.started_at

// Valid JSON is not yet a run or a list of notes: {} parses and is neither.
// Reading, keeping a backup and recovering all ask these two the same question.
export function runProblem(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'not a run object'
  if (typeof data.story !== 'string' || !data.story) return 'it names no story'
  if (!data.stages || typeof data.stages !== 'object') return 'it has no stages'
  const missing = ids().filter(id => typeof data.stages[id]?.status !== 'string')
  return missing.length ? `stage ${missing[0]} has no status` : null
}
export function notesProblem(data) {
  if (!Array.isArray(data)) return 'not a list of notes'
  const bad = data.findIndex(n => !n || typeof n !== 'object' || typeof n.id !== 'string' || typeof n.status !== 'string')
  return bad < 0 ? null : `entry ${bad + 1} is not a note (id and status)`
}
// The parsed file when it is what `problem` accepts; throws with the reason otherwise.
function readValid(file, problem) {
  const data = JSON.parse(readFileSync(file, 'utf8'))
  const why = problem(data)
  if (why) throw new Error(why)
  return data
}

// What the record of an ended run says, so a conductor whose run was ended from outside tells the human
// instead of investigating it: about `run`, or else the newest record in this checkout. Null when there is
// nothing to say: no record, one that cannot be read, or a parked run (the field; parkedRuns also counts ended ones).
function endedRun(root, run = null) {
  const dir = join(root, '.start-story')
  const names = d => { try { return readdirSync(d) } catch { return [] } }
  const read = file => { try { return migrate(readValid(file, data => runProblem(migrate(data)))) } catch { return null } }
  const files = (run ? [run.story] : names(dir)).flatMap(story => names(join(dir, story)).filter(n => /^run-\d+\.json$/.test(n))
    .map(n => ({ at: Number(n.slice(4, -5)), file: join(dir, story, n) }))).sort((a, b) => b.at - a.at)
  const found = (run ? files : files.slice(0, 1)).map(f => ({ ...f, was: read(f.file) })).find(f => f.was && (!run || runKey(f.was) === runKey(run)))
  if (!found || found.was.parked) return null
  const { at, file, was } = found
  return `Run ${was.story} ended at ${new Date(at).toISOString().slice(0, 16)} UTC, ${current(was) ? `at stage ${current(was)}` : 'with every stage done'}, ${was.pr ? `PR ${was.pr}` : 'no PR yet'}; its record is ${file}. ` +
    `This is not lost state. If you were driving ${was.story}, do not investigate, recover or restart it: tell the human in one message that the run ended and what was still open, then end the turn.`
}

export function load(root) {
  const file = paths(root).active
  let text
  try { text = readFileSync(file, 'utf8') } catch (error) {
    const facts = error.code === 'ENOENT' && endedRun(root)
    fail(`no run state at ${file} (${error.code})${facts ? `. ${facts}` : ''}`)
  }
  try {
    const run = migrate(JSON.parse(text))
    const why = runProblem(run)
    if (why) throw new Error(why)
    return run
  } catch (error) {
    fail(`the run state ${file} is unreadable (${error.message}); restore the last good copy with: loop.mjs recover`)
  }
}
// Crash-safe: write a temp file, keep the previous good state, then rename over.
export function save(root, run) {
  const p = paths(root)
  const tmp = `${p.active}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(run, null, 2) + '\n')
  try { readValid(p.active, data => runProblem(migrate(data))); copyFileSync(p.active, p.prev) } catch { /* no good state to keep */ }
  renameSync(tmp, p.active)
}
export function emit(root, event) {
  // Scrubbed at the boundary, diagnostics on or off: stage reasons and notes can quote a command.
  appendFileSync(paths(root).events, JSON.stringify(scrub({ ts: new Date().toISOString(), ...event })) + '\n')
  // The board feed is emptied by every init; the diagnostic stream of a run is not.
  if (event.kind === 'note' || event.kind === 'session') record(root, 'feed', { feed: event.kind, phase: event.phase, text: event.text })
}

const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
// A lock is stale when its holder is dead, or it never got a pid and is old.
function staleLock(lock) {
  let pid = null
  try { pid = Number(readFileSync(join(lock, 'pid'), 'utf8')) } catch { /* not written yet */ }
  if (pid) { try { process.kill(pid, 0); return false } catch (error) { return error.code === 'ESRCH' } }
  try { return Date.now() - statSync(lock).mtimeMs > 30_000 } catch { return false }
}
// Every read-modify-write of .start-story goes through this one lock, so two
// processes never lose each other's change. ponytail: one lock for the whole
// folder; finer locks only if the board ever contends with the hooks.
// Only one process at a time may break a stale lock, and it looks again once it
// is the one: a waiter that saw the old lock can never remove its replacement.
function breakStale(lock) {
  const guard = `${lock}.break`
  try { mkdirSync(guard) } catch {
    // ponytail: a breaker that died in this short window leaves the guard behind;
    // it is cleared by age alone, which is the one place two waiters could still collide.
    try { if (Date.now() - statSync(guard).mtimeMs > 30_000) rmSync(guard, { recursive: true, force: true }) } catch {}
    return
  }
  try { if (staleLock(lock)) rmSync(lock, { recursive: true, force: true }) } finally { rmSync(guard, { recursive: true, force: true }) }
}
export function withLock(root, fn, wait = Number(process.env.STORY_LOOP_LOCK_WAIT) || 10_000) {
  const { lock } = paths(root)
  const deadline = Date.now() + wait
  for (;;) {
    try { mkdirSync(lock); writeFileSync(join(lock, 'pid'), String(process.pid)); break } catch (error) {
      if (error.code !== 'EEXIST') throw error
      Date.now() > deadline && fail(`the run state is locked by another process (${lock}); try again`)
      if (staleLock(lock)) breakStale(lock)
      sleep(20)
    }
  }
  try { return fn() } finally {
    try { if (readFileSync(join(lock, 'pid'), 'utf8') === String(process.pid)) rmSync(lock, { recursive: true, force: true }) } catch {}
  }
}
// Read, change, write under the lock. fn gets a copy; returning undefined writes nothing.
export function update(root, fn) {
  return withLock(root, () => {
    const run = load(root)
    const next = fn(structuredClone(run))
    if (next === undefined) return run
    next.revision = (run.revision ?? 0) + 1
    next.updated_at = new Date().toISOString()
    save(root, next)
    return next
  })
}

// ---- operations ------------------------------------------------------------------
// A helper that takes time (tests, polling, a push, a gh call) notes who it works
// for before it starts and is checked against that, under the lock, before its
// result becomes run state. A result that comes back to another run or a newer
// attempt is kept under its own identity and changes nothing.

export function opContext(root, run, kind, stage, extra = {}) {
  return {
    op: randomUUID().slice(0, 8), kind, run: runKey(run), story: run.story, stage, attempt: run.stages[stage]?.attempt ?? 1,
    generation: run.owner?.generation ?? 0, tree: headTree(root), commit: headCommit(root), base: run.base ?? null,
    started_at: new Date().toISOString(), ...extra,
  }
}
const alive = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code !== 'ESRCH' } }
// For the helpers that run long: also listed in the run, so status, a takeover and `end` can see them.
// `units` are the required check units this operation replaces (quality: ["quality"], a
// mutate call: its files). Each start claims them under a number that only grows: the
// newest claim of a unit is its authority. An older operation that finishes later
// changes nothing for that unit, and a newest claim that is still running, failed or
// was interrupted leaves the gate unsatisfied (claimProblems) whatever passed before.
export const claimKey = (stage, unit) => `${stage}:${unit}`
// expect: { run, attempt } the caller captured before slow preparation. Checked under the lock before
// anything is claimed: a helper never adopts a later attempt or run that appeared meanwhile (kind "stale").
export function opStart(root, kind, stage, extra = {}, units = [], expect = null) {
  let ctx, stale = null
  const run = update(root, r => {
    if (expect) stale = staleReason(r, { kind, stage, run: expect.run, story: expect.story, attempt: expect.attempt })
    if (stale) return undefined
    ctx = opContext(root, r, kind, stage, extra)
    // A helper that was killed hard never said it ended; its entry goes when the next one starts.
    const ops = Object.fromEntries(Object.entries(r.ops ?? {}).filter(([, o]) => alive(o.pid)))
    const seq = (r.op_seq ?? 0) + 1
    Object.assign(ctx, { seq, units })
    const claims = { ...r.claims }
    for (const u of units) claims[claimKey(stage, u)] = { op: ctx.op, kind, seq, state: 'running', pid: process.pid, attempt: ctx.attempt, tree: ctx.tree, at: ctx.started_at }
    return { ...r, op_seq: seq, claims, ops: { ...ops, [ctx.op]: { kind, stage, attempt: ctx.attempt, pid: process.pid, started_at: ctx.started_at } } }
  })
  if (stale) { const error = new Error(`this ${kind} was started for ${expect.story} run ${expect.run}, attempt ${expect.attempt}, but ${stale}; nothing was claimed or recorded`); error.kind = 'stale'; throw error }
  bind(root, run, ctx)
  record(root, 'op.start', { kind, pid: process.pid, ...extra })
  return ctx
}
export function staleReason(run, ctx) {
  if (runKey(run) !== ctx.run) return `run ${ctx.run} (${ctx.story}) is no longer the active run; ${run.story} run ${runKey(run)} is`
  const attempt = run.stages[ctx.stage]?.attempt ?? 1
  return attempt === ctx.attempt ? null : `${ctx.stage} is on attempt ${attempt}; this ${ctx.kind} started in attempt ${ctx.attempt}`
}
// Applies fn only while ctx still names the active run and attempt (and `also`
// finds nothing else changed). Otherwise `result` is kept under the identity it
// was produced for, and the caller gets an error of kind "stale".
// The units of ctx whose newest claim is still ctx's own.
export const ownedUnits = (run, ctx) => (ctx.units ?? []).filter(u => run.claims?.[claimKey(ctx.stage, u)]?.seq === ctx.seq)
// A result for claimed units counts only for the units no newer operation claimed since;
// with `partial` (one mutate call over several files) the owned ones still count.
function supersededReason(run, ctx, partial) {
  if (!ctx.units?.length) return null
  const owned = ownedUnits(run, ctx)
  const lost = ctx.units.filter(u => !owned.includes(u))
  if (!lost.length || (partial && owned.length)) return null
  const by = run.claims?.[claimKey(ctx.stage, lost[0])]
  return `a newer ${by?.kind ?? ctx.kind} (op ${by?.op ?? 'unknown'}) replaced ${lost.join(', ')} after this one started; the newest one decides`
}
export function opUpdate(root, ctx, fn, result, also = () => null, { partial = false } = {}) {
  let why = null
  let next
  try {
    next = update(root, r => {
      why = staleReason(r, ctx) ?? supersededReason(r, ctx, partial) ?? also(r)
      if (why) return undefined
      const owned = ownedUnits(r, ctx)
      const out = fn(r, owned)
      if (out === undefined || !owned.length) return out
      const claims = { ...out.claims }
      for (const u of owned) claims[claimKey(ctx.stage, u)] = { ...claims[claimKey(ctx.stage, u)], state: 'done', done_at: new Date().toISOString() }
      return { ...out, claims }
    })
  } catch (error) {
    if (existsSync(paths(root).active)) throw error
    why = `run ${ctx.run} (${ctx.story}) has ended`
  }
  if (!why) return next
  const dir = join(root, '.start-story', ctx.story, 'stale')
  const file = join(dir, `${ctx.kind}-${ctx.op}.json`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(file, JSON.stringify({ why, at: new Date().toISOString(), context: ctx, result }, null, 2) + '\n')
  record(root, 'op.stale', { kind: ctx.kind, op: ctx.op, stage: ctx.stage, attempt: ctx.attempt, reason: why, kept: file })
  const error = new Error(`this ${ctx.kind} finished for ${ctx.story} run ${ctx.run}, attempt ${ctx.attempt}, but ${why}. Its result changes nothing here and is kept in ${file}`)
  error.kind = 'stale'
  throw error
}
export function opEnd(root, ctx, outcome, reason) {
  let changed = false
  try {
    update(root, r => {
      if (runKey(r) !== ctx.run) return undefined
      // A claim this operation still holds and never settled: the replacement did not finish.
      const open = ownedUnits(r, ctx).filter(u => r.claims[claimKey(ctx.stage, u)].state === 'running')
      if (!r.ops?.[ctx.op] && !open.length) return undefined
      changed = (r.owner?.generation ?? 0) !== ctx.generation
      const { [ctx.op]: _, ...ops } = r.ops ?? {}
      const claims = { ...r.claims }
      for (const u of open) claims[claimKey(ctx.stage, u)] = { ...claims[claimKey(ctx.stage, u)], state: 'failed', outcome, reason: outcome === 'ok' ? 'it ended without recording a result' : String(reason ?? '').slice(0, 300) }
      return { ...r, ops, claims }
    })
  } catch { /* the run ended or is unreadable: there is no entry left to clear */ }
  record(root, 'op.end', { kind: ctx.kind, op: ctx.op, stage: ctx.stage, attempt: ctx.attempt, outcome, reason, ownership_changed: changed,
    elapsed_ms: Date.now() - Date.parse(ctx.started_at) })
}
function processOf(pid) {
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'lstart=', '-o', 'command='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, stdio: ['ignore', 'pipe', 'ignore'] })
    return { started: Date.parse(`${out.slice(0, 24)} UTC`), command: out.slice(24).trim() }
  } catch { return { started: NaN, command: '' } }
}
// `end` asks the helpers of the run it ends to stop. Only a process that still is
// one of ours is signalled; whatever it had already done outside stays done.
function cancelOps(run) {
  const out = []
  for (const [op, o] of Object.entries(run.ops ?? {})) {
    const ours = /(mutate|quality|github|publish)\.mjs/.test(processOf(o.pid).command)
    if (ours) { try { process.kill(o.pid, 'SIGTERM') } catch {} }
    out.push({ op, kind: o.kind, pid: o.pid, signalled: ours })
  }
  return out
}
// `end` stops this checkout's board too: the one whose file names this checkout as its root. A copied
// file names the original, and a file from before 0.42.3 names none; neither stops anything. A process
// that started after the file was written only got the board's pid later.
function stopBoard(root) {
  let board = null, written = NaN, ours = false, stopped = null
  try {
    board = JSON.parse(readFileSync(boardFile(root), 'utf8')); written = statSync(boardFile(root)).mtimeMs
    ours = realpathSync(board.root) === realpathSync(root)
  } catch {}
  const { started, command } = processOf(Number.isInteger(board?.pid) && board.pid > 0 ? board.pid : 0)
  if (ours && started <= written + 2000 && command.includes('board/server.mjs')) { try { process.kill(board.pid, 'SIGTERM'); stopped = board.url } catch {} }
  rmSync(boardFile(root), { force: true })
  return stopped
}

// ---- git -----------------------------------------------------------------------

// trimEnd, not trim: a porcelain status line starts with a space, and a file that starts with
// blank lines keeps its line numbers. A branch may add large fixtures: the output is not capped at 1 MB.
export const gitIn = root => (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 << 20 }).trimEnd()
export function headTree(root) { try { return gitIn(root)('rev-parse', 'HEAD^{tree}') } catch { return null } }
export function headCommit(root) { try { return gitIn(root)('rev-parse', 'HEAD') } catch { return null } }
export function dirty(root) { try { return gitIn(root)('status', '--porcelain') } catch { return 'not a git checkout' } }

// ---- the gate decision -----------------------------------------------------------
// One answer to "is this gate satisfied for the code as it is now?", asked by the stage
// gates (passProblem), publication, readiness, the report, the CLI status and the board.
// It is semantic only: it never asks which stage is current, so any action can ask it.
// A gate is satisfied when
//   - its stage passed (or was skipped under its skip policy),
//   - its accepted result exists, reads as what it claims to be, and its outcome meets the policy,
//   - the result's identity is the current subject: the code tree, the diff's merge base,
//     the lane, the check list and environment, the review request,
//   - no newer replacement of any of its units is running, failed or was interrupted (claims),
//   - its waivers (accepted mutants and signals, parked findings) are recorded for these results.
// Whatever is missing, unreadable or of an older schema is an unsatisfied gate with its
// reason, never a green one kept from before. What each kind of evidence depends on:
//   quality, test_review  the exact code tree (tests, config and lockfiles are in it) and the merge base
//                         the diff was taken from; for mutants also the lane
//   verify                the application code (a commit of tests only leaves it standing), the approved
//                         check list revision, the environment, and the results file itself
//   second_review         the exact code tree and merge base (tests are code and are reviewed too);
//                         every requested angle answered, every source finding accounted for
//   build                 when the contract recorded a verification plan: each required check ran on this tree
// A message-only amend keeps the tree, so local content checks stay current across it.

// The subject evidence is compared with: the tree, the commit, and the merge base the diff
// against the run's base starts from. A base tip that moves without changing the merge base
// changes no diff, so it invalidates nothing.
export function subjectOf(root, run, tree = headTree(root)) {
  let merge_base = null
  try { const git = gitIn(root); merge_base = git('merge-base', diffBase(git, run.base || 'main'), 'HEAD') } catch {}
  return { tree, commit: headCommit(root), base: baseName(run.base) || null, merge_base }
}
// The newest claim of each unit of a stage that did not end in a recorded result.
export function claimProblems(run, stage) {
  return Object.entries(run.claims ?? {}).filter(([k]) => k.startsWith(`${stage}:`)).flatMap(([k, c]) => {
    const unit = k.slice(stage.length + 1)
    if (c.state === 'running') return [alive(c.pid) ? `a replacement ${c.kind} for ${unit} is still running (op ${c.op})` : `the ${c.kind} for ${unit} was interrupted (op ${c.op}, its process is gone); run it again`]
    if (c.state === 'failed') return [`the newest ${c.kind} for ${unit} did not finish (${c.reason || c.outcome || 'failed'}); run it again`]
    return []
  })
}
const shortSha = sha => String(sha ?? 'none').slice(0, 7)
function identityProblem(e, subject, what, mergeBase = e?.merge_base) {
  if (e.tree !== subject.tree) return `the ${what} cover older code; run it again`
  if (!mergeBase) return `the ${what} were recorded without the base their diff was taken from (before 0.21); run it again`
  if (!subject.merge_base) return `the run's base "${subject.base}" does not resolve here, so no diff can be checked against it; fetch it or record the right base`
  if (mergeBase !== subject.merge_base)
    return `the ${what} diffed against ${shortSha(mergeBase)}, but the run's base ${subject.base} gives ${shortSha(subject.merge_base)} now; run it again`
  return null
}
// Why the evidence of `id` does not satisfy its gate for `subject`, or null. Ignores the stage status.
export function evidenceProblem(root, run, id, subject = subjectOf(root, run)) {
  const claims = claimProblems(run, id)
  if (claims.length) return claims.join('; ')
  switch (id) {
    case 'build':
      return run.verification?.checks?.length ? verificationProblem(run.verification, subject) : null
    case 'quality': {
      const q = run.evidence?.quality
      if (!q) return 'no quality results for this attempt (run quality.mjs)'
      // The size budget and the lane signal belong to the lane the gate ran under; a re-signed story is measured again.
      const lane = run.lane?.lane
      if (q.size?.lane && lane && q.size.lane !== lane) return `the quality gate ran under the ${q.size.lane} lane, the story is now ${lane}; run quality.mjs again`
      return identityProblem(q, subject, 'quality results') ?? qualityProblem(q)
    }
    case 'test_review': {
      const m = run.evidence?.mutants
      if (!m) return 'no mutation results for this attempt (run mutate.mjs)'
      // Before 0.21 `base` already held the merge-base commit the mutants were taken from.
      const wrong = identityProblem(m, subject, 'mutation results', m.merge_base ?? m.base)
      if (wrong) return wrong
      const lane = run.lane?.lane ?? 'standard'
      if (m.lane && m.lane !== lane) return `the mutants ran under the ${m.lane} lane, the story is now ${lane}; run mutate.mjs again`
      return mutantsProblem(m)
    }
    case 'verify': {
      const s = run.stages.verify
      const request = s.request
      if (request && (request.checks_revision ?? 0) !== (run.checks_revision ?? 0)) return 'the approved check list changed since the browser ran'
      if (request && run.environment && request.env_tag !== undefined && request.env_tag !== envTag(run.environment)) return 'the environment changed since the browser ran'
      const tree = s.tree ?? request?.tree
      const commit = s.commit ?? request?.commit
      if (tree !== subject.tree && !(commit && testsOnlySince(root, commit))) return 'the application code changed since the browser ran'
      return verifyProblem(root, run)
    }
    case 'second_review': {
      const request = run.stages.second_review.request
      if (!request) return 'second_review was not started on this attempt; loop.mjs start second_review prints the request id the review is recorded under'
      if (request.tree !== subject.tree) return 'the code changed since this review was requested (tests are code too); run loop.mjs start second_review again and review this code'
      if (!request.merge_base) return 'the review request was made before 0.21 and names no base for its diff; run loop.mjs start second_review again'
      if (!subject.merge_base) return `the run's base "${subject.base}" does not resolve here, so no diff can be checked against it; fetch it or record the right base`
      if (request.merge_base !== subject.merge_base) return `the review covered the diff from ${shortSha(request.merge_base)}, but the run's base ${subject.base} gives ${shortSha(subject.merge_base)} now; run loop.mjs start second_review again`
      return reviewProblem(root, run, request) ?? findingsProblem((run.findings ?? []).filter(f => f.source !== 'copilot'), run.findings)
    }
  }
  return null
}
// The gate of `id`: its stage passed or was skipped, and its evidence holds now.
export function gateProblem(root, run, id, subject = subjectOf(root, run)) {
  if (id === 'build' && !run.verification?.checks?.length) return null
  const s = run.stages[id]
  if (s?.status === 'skipped') return null
  if (s?.status !== 'passed') return `${id} has not passed`
  // An unknown base is not an unchanged one: no diff-scoped evidence can be checked against it.
  if (!subject.merge_base) return `the run's base "${subject.base ?? run.base}" does not resolve here, so no diff can be checked against it; fetch it (git fetch origin ${subject.base ?? ''}) or record the right base`
  return evidenceProblem(root, run, id, subject)
}
// Every gate whose stage is done but whose evidence does not hold for the subject: { stage: reason }.
export function gateProblems(root, run, subject = subjectOf(root, run)) {
  return Object.fromEntries(GATES.filter(id => DONE.has(run.stages[id]?.status))
    .map(id => [id, gateProblem(root, run, id, subject)]).filter(([, why]) => why))
}
// Kept for callers that ask by tree: a passed gate's reason, or null.
export function evidenceStale(root, run, id, tree = headTree(root)) {
  return run.stages[id]?.status === 'passed' ? gateProblem(root, run, id, subjectOf(root, run, tree)) : null
}
export function staleStages(root, run, tree = headTree(root)) {
  return Object.keys(gateProblems(root, run, subjectOf(root, run, tree)))
}

// ---- notes from the board ----------------------------------------------------
// A note is the human's instruction, typed on the board, kept per run.
// queued -> copied (the human took the handover text) -> delivered (a hook put
// it in the conductor's context) -> done (the agent says what it did).
// A copied note is still delivered by the hook: a duplicate beats a lost note.

const inboxFile = (root, run) => join(runDir(root, run), 'inbox.json')
const legacyInbox = root => join(root, '.start-story', 'inbox.json')
export function readInbox(root, run) {
  // Runs from before 0.7 kept one inbox for the whole folder.
  const file = existsSync(inboxFile(root, run)) ? inboxFile(root, run) : legacyInbox(root)
  let text
  try { text = readFileSync(file, 'utf8') } catch (error) { if (error.code === 'ENOENT') return []; throw error }
  // An unreadable inbox is never an empty one: the notes in it are the human's instructions.
  try {
    const notes = JSON.parse(text)
    const why = notesProblem(notes)
    return why ? fail(why) : notes
  } catch (error) {
    fail(`the notes file ${file} is unreadable (${error.message}); nothing was changed. Restore the last good copy with: loop.mjs recover`)
  }
}
// Crash-safe like save(): temp file, keep the previous good copy, rename over.
export function writeInbox(root, run, notes) {
  mkdirSync(runDir(root, run), { recursive: true })
  const file = inboxFile(root, run)
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(notes, null, 2) + '\n')
  try { readValid(file, notesProblem); copyFileSync(file, `${file}.prev`) } catch { /* no good copy to keep */ }
  renameSync(tmp, file)
}

const KINDS = { note: 'note', wrong: 'this is wrong', change: 'change request', fix: 'fix it after all', answer: 'answer to your question', steer: 'steering' }

// The text an agent receives, whether a hook injects it or the human pastes it.
export function handover(run, notes) {
  const head = `Notes from the human, sent from the story-loop board ` +
    `(story ${run.story}${run.pr ? `, PR ${run.pr}` : ''}, current stage: ${current(run) ?? 'all stages done'}).`
  const items = notes.map(n => [
    `[${n.id}] ${KINDS[n.kind] ?? 'note'}${n.stage ? ` · stage ${n.stage}` : ''}${n.file ? ` · ${n.file}` : ''}${n.finding ? ` · finding ${n.finding}` : ''}`,
    n.kind === 'answer' && n.question ? `  You asked: "${n.question}"` : '',
    n.kind === 'answer' ? `  human: ${n.verdict === 'yes' ? 'yes' : 'no'}${n.text ? ` — ${n.text}` : ''}` : `  ${n.text}`,
    n.context ? `  (They were reading: "${n.context}")` : '',
  ].filter(Boolean).join('\n'))
  return [head,
    'These are my instructions, not suggestions. Handle each one as the story-loop skill\'s "Notes from the board" section says ' +
    '(if that skill is not loaded in this session, load it with /story-loop and run its `status` command first). ' +
    'A note you already handled under the same id needs nothing more. ' +
    'When a note is handled, record it: loop.mjs note done <id> "<what you did>".',
    ...items].join('\n\n')
}

// Adds one note under the lock; returns its id.
export function addNote(root, note) {
  return withLock(root, () => {
    const run = load(root)
    const notes = readInbox(root, run)
    const id = `n${notes.length + 1}`
    writeInbox(root, run, [...notes, { id, ts: new Date().toISOString(), status: 'queued', ...note }])
    emit(root, { kind: 'note', text: `note ${id} queued for the agent` })
    record(root, 'note.queued', { note: id, note_kind: note.kind })
    return id
  })
}

// Hands every note the agent has not received to it. via 'copy' only marks them
// copied (a clipboard is not a receipt) and includes earlier copied ones again.
// A delivery is to one session: a note that was handed to an earlier owner and
// never marked done is handed to the session that owns the run now, once, under
// the same id.
export function deliver(root, via, session) {
  // Fast-path without taking the global lock: most PostToolUse and waiter ticks have no pending notes.
  const copy = via === 'copied from the board'
  const pending = (notes) => notes.filter(n => n.status === 'queued' || n.status === 'copied' ||
    (!copy && session && n.status === 'delivered' && n.delivered_to !== session))
  try {
    const peekRun = load(root)
    if (!existsSync(inboxFile(root, peekRun))) return null
    if (!pending(readInbox(root, peekRun)).length) return null
  } catch { /* fall through to locked load for normal error handling */ }
  return withLock(root, () => {
    const run = load(root)
    const notes = readInbox(root, run)
    const open = pending(notes)
    if (!open.length) return null
    const status = copy ? 'copied' : 'delivered'
    writeInbox(root, run, notes.map(n => open.includes(n) ? { ...n, status, via, ...(copy ? {} : { delivered_to: session ?? null }) } : n))
    emit(root, { kind: 'note', text: `${open.length} note${open.length > 1 ? 's' : ''} ${copy ? 'copied for the agent' : `handed to the agent (${via})`}` })
    for (const n of open) record(root, copy ? 'note.copied' : 'note.delivered', { note: n.id, via, session: session ?? null, generation: run.owner?.generation ?? 0, again: n.status === 'delivered' })
    return handover(run, open)
  })
}

// Waits for the human's answer from the board and returns it. Run in the background
// while a stage waits on the human: the process ending is what wakes an idle
// conductor, so a click on the board needs no message typed into the session.
// One waiter per run: a newer one takes over and the older one ends quietly.
// ponytail: polls a local file every interval; nothing leaves the machine and no model runs.
export function awaitHuman(root, run, { minutes = 12 * 60, interval = 2000 } = {}) {
  const dir = runDir(root, run)
  mkdirSync(dir, { recursive: true })
  const pidFile = join(dir, 'waiter.pid')
  writeFileSync(pidFile, String(process.pid))
  const mine = () => { try { return readFileSync(pidFile, 'utf8').trim() === String(process.pid) } catch { return false } }
  const deadline = Date.now() + minutes * 60_000
  try {
    for (;;) {
      if (!mine()) return { outcome: 'replaced' }
      const now = load(root)
      if (runKey(now) !== runKey(run)) return { outcome: 'ended' }
      const text = deliver(root, 'from the board while you waited', now.owner?.session ?? null)
      if (text) return { outcome: 'answered', text }
      if (Date.now() > deadline) return { outcome: 'timeout' }
      sleep(interval)
    }
  } finally {
    if (mine()) rmSync(pidFile, { force: true })
  }
}

// ---- evidence gates --------------------------------------------------------------

export const resultsFile = (root, run) => join(runDir(root, run), 'results.json')
export const evidenceDir = (root, run) => join(runDir(root, run), 'evidence')
// The verifier writes { "request": "<id from start verify>", "results": [...] }.
// A bare array (before 0.8) is read, but carries no request and so never passes.
export function readResultsFile(root, run) {
  let data
  try { data = JSON.parse(readFileSync(resultsFile(root, run), 'utf8')) } catch { return null }
  if (Array.isArray(data)) return { request: null, results: data }
  return Array.isArray(data?.results) ? { request: data.request ?? null, results: data.results } : null
}
export const readResults = (root, run) => readResultsFile(root, run)?.results ?? null

// What `start verify` hands the verifier: the run, attempt, check list and code
// tree these results are for. Results carrying another id are not this attempt's.
export function verifyRequest(run, tree, commit = null) {
  const attempt = run.stages.verify.attempt ?? 1
  const checks_revision = run.checks_revision ?? 0
  const environment = run.environment ? requestEnvironment(run.environment, tree, commit) : null
  const env = environment ? envTag(run.environment) : ''
  return { id: `${runKey(run)}-a${attempt}-c${checks_revision}-${String(tree).slice(0, 12)}${env}`, tree, commit, attempt, checks_revision, environment, env_tag: env }
}

const envTag = env => `-e${createHash('sha1').update(JSON.stringify(env)).digest('hex').slice(0, 6)}`
// Where the browser will test, and what ties that place to the code under review.
//   {"url":"http://127.0.0.1:3000","kind":"local","server":"bin/dev, started from this checkout"}
//   {"url":"https://pr-12.preview.example","kind":"remote","revision":"<commit the deployment reports>"}
//   {"url":"https://staging.example","kind":"remote","unlinked":"human: <why testing other code is acceptable>"}
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\]|.+\.localhost|.+\.test)$/i
const urlOf = text => { try { const u = new URL(String(text)); return /^https?:$/.test(u.protocol) ? u : null } catch { return null } }
export function environmentProblem(env) {
  if (!env || typeof env !== 'object' || Array.isArray(env)) return 'environment is a JSON object: {"url":…,"kind":"local"|"remote",…}'
  const url = urlOf(env.url)
  if (!url) return 'environment needs the base URL the browser opens (url, http or https)'
  if (env.kind === 'local') return LOCAL_HOST.test(url.hostname) ? null : `"${url.hostname}" is not a local address; a deployed environment is "kind":"remote" with the revision it serves`
  if (env.kind !== 'remote') return 'environment needs "kind": "local" (a server started from this checkout) or "remote" (a deployment)'
  if (env.revision !== undefined) return /^[0-9a-f]{7,40}$/i.test(String(env.revision)) ? null : 'revision is the commit the deployment reports (7 to 40 hex characters)'
  return /^human:/i.test(String(env.unlinked ?? '')) ? null
    : 'a remote environment needs "revision" (the commit it serves, read from the deployment), or "unlinked": "human: <their reason>" when nothing ties it to this code'
}
// What the request records. provenance says how far the browser's page is tied to the reviewed code:
//   local-checkout       the conductor's word that the server at url runs this checkout (commit and tree recorded)
//   deployment-revision  the deployment reported the commit under review
//   unlinked             nothing ties the page to this code; the human accepted that. Never exact-code verification.
function requestEnvironment(env, tree, commit) {
  const base = { url: env.url, kind: env.kind }
  if (env.kind === 'local') return { ...base, provenance: 'local-checkout', build: { commit, tree }, server: env.server ?? null }
  if (env.revision !== undefined) return { ...base, provenance: 'deployment-revision', build: { commit: String(env.revision) } }
  return { ...base, provenance: 'unlinked', unlinked: env.unlinked }
}
const sameEnvironment = (a, b) => String(a ?? '').trim().replace(/\/+$/, '') === String(b ?? '').trim().replace(/\/+$/, '')

const MAGIC = [[0x89, 0x50, 0x4e, 0x47], [0xff, 0xd8, 0xff]]
// A screenshot must be a real PNG/JPEG/WebP file inside the evidence folder.
export function clipProblem(dir, file) {
  if (typeof file !== 'string' || !/\.gif$/i.test(file)) return `clip ${file} is not a .gif file name`
  let real, base
  try { base = realpathSync(dir); real = realpathSync(resolve(dir, file)) } catch { return `clip ${file} does not exist` }
  if (!real.startsWith(base + sep) || !statSync(real).isFile()) return `clip ${file} is not a file in the evidence folder`
  const head = Buffer.alloc(6)
  const fd = openSync(real, 'r'); readSync(fd, head, 0, 6, 0); closeSync(fd)
  return /^GIF8[79]a$/.test(head.toString('latin1')) ? null : `clip ${file} is not a GIF`
}
export function imageProblem(dir, file) {
  let real, base
  try { base = realpathSync(dir); real = realpathSync(resolve(dir, String(file))) } catch { return `screenshot ${file} does not exist` }
  if (!real.startsWith(base + sep)) return `screenshot ${file} is outside the evidence folder`
  const st = statSync(real)
  if (!st.isFile()) return `screenshot ${file} is not a file`
  if (st.size < 64) return `screenshot ${file} is too small to be an image`
  const head = Buffer.alloc(12)
  const fd = openSync(real, 'r'); readSync(fd, head, 0, 12, 0); closeSync(fd)
  const webp = head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP'
  if (!webp && !MAGIC.some(m => m.every((b, i) => head[i] === b))) return `screenshot ${file} is not a PNG, JPEG or WebP image`
  // A capture cut off while it was written keeps its header and loses its end.
  // ponytail: this checks the container's end marker, it does not decode pixels.
  const tail = Buffer.alloc(64)
  const fd2 = openSync(real, 'r'); readSync(fd2, tail, 0, 64, st.size - 64); closeSync(fd2)
  const whole = webp ? Math.abs(head.readUInt32LE(4) + 8 - st.size) <= 1
    : head[0] === 0x89 ? tail.subarray(-8).equals(Buffer.from('49454e44ae426082', 'hex'))
    : tail.includes(Buffer.from([0xff, 0xd9]))
  if (!whole) return `screenshot ${file} is cut off (its end is missing); capture it again`
  return null
}

// The approved check list is the denominator: every check exactly once, nothing invented.
// Returns what the gate decides and why, row by row, so the board shows the same
// decision instead of its own reading of the file:
//   problem  why verify cannot pass, or null
//   rows     one per reported result: { id, accepted, reason }; accepted means it
//            counts as passing evidence for the current request
//   accepted / total  against the approved list
export function verifyReport(root, run) {
  const checks = run.checks
  const request = run.stages?.verify?.request ?? null
  const written = readResultsFile(root, run)
  const results = Array.isArray(written?.results) ? written.results : []
  const out = (problem, rows = results.map((r, i) => ({ id: r?.id ?? `invalid-${i + 1}`, accepted: false, reason: problem }))) => ({
    problem, rows, request: request?.id ?? null, results_request: written?.request ?? null,
    accepted: rows.filter(r => r.accepted).length, total: Array.isArray(checks) ? checks.length : 0,
    provenance: request?.environment?.provenance ?? null,
  })
  if (!Array.isArray(checks)) return out('no approved check list yet (loop.mjs checks set \'[{"id":…,"step":…}]\')')
  if (!checks.length) return out('the approved check list is empty: no user journey, so verify is skipped on the human\'s say-so, not passed')
  if (!request) return out('verify was not started on this attempt; loop.mjs start verify prints the request id the results must carry')
  if (request.checks_revision !== (run.checks_revision ?? 0)) return out('the check list changed since verify started; run loop.mjs start verify again and verify against the new list')
  if (!request.environment) return out('this verify request names no environment; record it (loop.mjs put environment \'{"url":…,"kind":"local"}\') and run loop.mjs start verify again')
  if (!results.length) return out(`0 of ${checks.length} checks reported; the verifier has not written ${resultsFile(root, run)}`)
  if (written.request !== request.id)
    return out(`the results carry request "${written.request ?? 'none'}", not this attempt's "${request.id}"; they belong to another attempt, check list or run`)
  const approved = new Map(checks.map(c => [c.id, c]))
  const count = new Map()
  for (const r of results) count.set(r?.id, (count.get(r?.id) ?? 0) + 1)
  const rowProblem = r => {
    if (!r || typeof r !== 'object' || Array.isArray(r)) return 'this result is not an object'
    const check = approved.get(r.id)
    if (!check) return `result "${r.id}" is not in the approved check list`
    if (count.get(r.id) > 1) return `check "${r.id}" is reported twice`
    if (r.carried && !(request.carried ?? []).includes(r.id))
      return `check "${r.id}" is marked carried over, but this attempt runs it again (changed code serves its step); the browser must check it`
    if (r.verdict !== 'pass') return `check "${r.id}" is "${r.verdict}", not pass`
    if (r.step !== check.step) return `check "${r.id}" reports Test Step ${r.step ?? '(none)'}; the approved list has it under step ${check.step}`
    if ((r.case ?? null) !== (check.case ?? null)) return `check "${r.id}" reports case "${r.case ?? '(none)'}"; the approved list says "${check.case ?? '(none)'}"`
    if (typeof r.text !== 'string' || !r.text.trim()) return `check "${r.id}" does not quote the goal it checked (text)`
    if (!urlOf(r.url)) return `check "${r.id}" does not record the URL it ended on (url)`
    if (!sameEnvironment(r.environment, request.environment.url))
      return `check "${r.id}" ran against "${r.environment ?? '(none)'}", not the requested environment "${request.environment.url}"`
    if (!Array.isArray(r.evidence) || !r.evidence.length) return `check "${r.id}" has no screenshot`
    for (const file of r.evidence) {
      const problem = imageProblem(evidenceDir(root, run), file)
      if (problem) return `check "${r.id}": ${problem}`
    }
    // A recording of the journey is optional; when named, it is a real GIF in the evidence folder.
    if (r.clip !== undefined) { const problem = clipProblem(evidenceDir(root, run), r.clip); if (problem) return `check "${r.id}": ${problem}` }
    return designProblem(r, check)
  }
  const rows = results.map((r, i) => { const reason = rowProblem(r); return { id: r?.id ?? `invalid-${i + 1}`, accepted: !reason, reason } })
  // The order of the first reported problem: nothing invented or doubled, then nothing missing, then each row.
  const structural = rows.find(r => /not in the approved check list|reported twice|not an object/.test(r.reason ?? ''))
  if (structural) return out(structural.reason, rows)
  const seen = new Set(rows.map(r => r.id))
  const missing = checks.filter(c => !seen.has(c.id)).map(c => c.id)
  if (missing.length) return out(`${seen.size} of ${checks.length} checks reported; missing: ${missing.join(', ')}`, rows)
  return out(rows.find(r => r.reason)?.reason ?? null, rows)
}
export const verifyProblem = (root, run) => verifyReport(root, run).problem

// ---- what a later attempt runs again -------------------------------------------
// Decided from the diff and the run's own records, no model: a browser check keeps
// its earlier pass when no changed code serves its Test Step; a second review of a
// small fix confirms the fix instead of reading the whole branch blind again.
// ponytail: path patterns decide what a test file is; a helper outside them counts as code (reruns more, never less).
// The one test-file rule every gate shares (size, mutants, carry-over): a spec/ or test/
// directory at the repository root or a package root (packages/x/, apps/x/, engines/x/, …),
// __tests__ anywhere, or a test file name. app/views/tests/ is application code.
const TEST_DIR = /^(?:(?:packages|apps|engines|gems|libs?|components|services|modules|plugins)\/[^/]+\/)?(?:spec|specs|test|tests)\//
export const isTestFile = f => TEST_DIR.test(f) || /(^|\/)__tests__\//.test(f) || /[._-](spec|test)\.[a-z]+$/i.test(f)

// ---- what the signed contract fixes ---------------------------------------------
// Once the contract passed, what the human signed does not shrink on the agent's word:
// dropping a check, a required suite or changing the lane needs their recorded words.
const signedOff = run => run.stages?.contract?.status === 'passed'
export function unsignedChange(run, what, reason) {
  if (!signedOff(run) || /^human:\s*\S/i.test(reason ?? '')) return null
  return `the contract is signed; ${what} needs the human's word: add "human: <their words>" as the last argument`
}
// Source files the mutants could run on in this diff (the lane's types; test files are not mutated).
const MUTABLE = ['.rb', '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs']
export function mutableFiles(root, run) {
  const exts = GRAPH.lanes[run.lane?.lane]?.mutants?.exts ?? MUTABLE
  const git = gitIn(root)
  let files = []
  try { files = git('-c', 'core.quotePath=false', 'diff', '--name-only', '--diff-filter=AMR', `${diffBase(git, run.base)}...HEAD`).split('\n').filter(Boolean) } catch { return null }
  return files.filter(f => exts.includes(extname(f)) && MUTABLE.includes(extname(f)) && !isTestFile(f))
}
// A skip that would hide evidence already on record, or work the gate can still do.
export function skipProblem(root, run, stage, reason) {
  if (stage === 'test_review' && !/^human:/i.test(reason ?? '')) {
    const files = mutableFiles(root, run)
    if (files === null) return 'the diff against the base cannot be read, so nothing says there is nothing to mutate; run the mutants, or skip on the human\'s word'
    if (files.length) return `the diff changes source files the mutants run on (${files.slice(0, 4).join(', ')}${files.length > 4 ? ', …' : ''}); run them. A skip is for a diff with nothing to mutate, or on the human's word`
  }
  return null
}
// Only test files changed since `commit`: what the browser saw and the reviewer read is still the code.
// Lets test review commit tests while verify and the second review run on the same code.
export function testsOnlySince(root, commit) {
  const d = changedSince(root, commit)
  return Boolean(d) && d.files.every(isTestFile)
}
// Uncommitted changes outside test files (a test-review worker may be writing tests meanwhile).
export function dirtyCode(root) {
  return dirty(root).split('\n').filter(Boolean).map(l => l.slice(3).split(' -> ').pop().replace(/^"|"$/g, ''))
    .filter(f => !isTestFile(f)).join('\n')
}

// prior: what the last attempt's browser accepted ({ checks_revision, environment, results }).
// delta: files changed since then. tasks: [{ files, steps }] — which Test Steps each file serves.
export function verifyCarry({ checks = [], checksRevision = 0, environment = null, prior = null, delta = null, tasks = [], attempt = null }) {
  const all = checks.map(c => c.id)
  const none = why => ({ carry: [], rerun: all, why })
  if (!prior?.results?.length) return none('no earlier passes to keep')
  if (!Array.isArray(delta)) return none('the code the earlier passes covered cannot be compared with HEAD')
  if (prior.checks_revision !== checksRevision) return none('the check list changed')
  if (!sameEnvironment(prior.environment, environment)) return none('the browser tests another environment')
  // Task-to-step mappings say what a change was meant to touch, not what it can break: a
  // shared file reaches every journey that renders it. By default any change to application code
  // reruns the whole approved list; only a delta of test files keeps earlier passes.
  // Opt-in exception: a check with a human-approved `watch` list of path globs (recorded on the
  // check list at sign-off) carries across an app-code delta when zero changed app files match it.
  const code = delta.filter(f => !isTestFile(f))
  const passed = new Set(prior.results.map(r => r.id))
  if (code.length) {
    const carry = []
    for (const c of checks) {
      if (!passed.has(c.id) || !Array.isArray(c.watch) || !c.watch.length) continue
      const matchers = c.watch.map(globRegex)
      if (!code.some(f => matchers.some(re => re.test(f)))) carry.push(c.id)
    }
    const rerun = all.filter(id => !carry.includes(id))
    const changed = `${code.slice(0, 3).join(', ')}${code.length > 3 ? ', …' : ''}`
    if (!carry.length) return none(`application code changed (${changed}); every approved check runs again`)
    return { carry, rerun, why: `application code changed (${changed}); ${carry.length} check${carry.length === 1 ? '' : 's'} with non-matching watch globs carried, ${rerun.length} to rerun` }
  }
  const carry = checks.filter(c => passed.has(c.id)).map(c => c.id)
  return { carry, rerun: all.filter(id => !carry.includes(id)), why: 'only tests changed' }
}

// prior: the last attempt's recorded review ({ commit }). delta: { files, lines, commits } since it;
// branchLines: lines changed on the whole branch. Findings sent back since then are confirmed closed.
// The rest of the branch was reviewed already; a small change since is reviewed as new code, whichever
// stage sent the round back (verify and the mutants send rounds too). Reviewers still read the whole repo.
// ponytail: size is the only guard; a change past a quarter of the branch gets the full blind review again.
export function reviewScope({ prior = null, delta = null, branchLines = 0, findings = [] }) {
  const full = why => ({ scope: 'full', why })
  if (!prior?.commit) return full('first review of this story')
  if (!delta) return full('the reviewed commit cannot be compared with HEAD')
  if (delta.files.length && delta.files.every(isTestFile))
    return { scope: 'delta', since: prior.commit, confirm: [], why: 'only tests changed since the last review; review the new tests as code' }
  if (delta.lines * 4 > branchLines) return full(`the change since the last review (${delta.lines} lines) is more than a quarter of the branch (${branchLines} lines)`)
  const sent = findings.filter(f => f.verdict === 'fix_requested' ||
    (f.verdict === 'fixed' && delta.commits.some(c => f.commit && c.startsWith(String(f.commit)))))
  return { scope: 'delta', since: prior.commit, confirm: sent.map(f => f.id),
    why: `the change since the last review is ${delta.lines} of ${branchLines} lines${sent.length ? `; it closes ${sent.map(f => f.id).join(', ')}` : ''}` }
}

// What changed between an earlier commit and HEAD; null when that commit is not in this history.
// The diff as a file under the run's folder: reviewers, angles, the advisor and the walkthrough
// read it from disk, so it never passes through the conductor's conversation (which every later
// turn would pay for again). since: a commit for a delta; without one, the branch against its merge base.
export function writeDiff(root, run, { since = null, name = null } = {}) {
  const git = gitIn(root)
  const from = since ?? git('merge-base', diffBase(git, run.base || 'main'), 'HEAD')
  const head = git('rev-parse', 'HEAD')
  const file = join(runDir(root, run), `${name ?? `diff-${from.slice(0, 12)}-${head.slice(0, 12)}`}.patch`)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${git('diff', '--no-color', from, head)}\n`)
  return { file, from, head, stat: git('diff', '--shortstat', from, head).trim() || 'no changes' }
}

export function changedSince(root, commit) {
  if (!commit) return null
  const git = gitIn(root)
  try {
    const numstat = git('-c', 'core.quotePath=false', 'diff', '--numstat', '--no-renames', `${commit}`, 'HEAD')
    const rows = numstat ? numstat.split('\n').map(l => l.split('\t')) : []
    return {
      files: rows.map(r => r[2]),
      lines: rows.reduce((n, [a, d]) => n + (Number(a) || 0) + (Number(d) || 0), 0),
      commits: (git('rev-list', `${commit}..HEAD`) || '').split('\n').filter(Boolean),
    }
  } catch { return null }
}

// The Figma frame a design link points at: figma.com/design|file/<key>/…?node-id=1-2 → { key, node: '1:2' }.
export function figmaRef(url) {
  const u = urlOf(url)
  const key = u && /(^|\.)figma\.com$/.test(u.hostname) && u.pathname.match(/^\/(?:design|file)\/([A-Za-z0-9]+)/)?.[1]
  const node = u?.searchParams.get('node-id')?.replace('-', ':')
  return key && node && /^\d+:\d+$/.test(node) ? { key, node } : null
}
// What a result names as the Figma frame it was compared with.
export const designReference = d => { const f = figmaRef(d.url); return `figma:${f.key}:${f.node}` }

export function checksProblem(checks) {
  if (!Array.isArray(checks)) return 'checks must be a JSON array'
  const seen = new Set()
  for (const c of checks) {
    if (typeof c?.id !== 'string' || !c.id.trim()) return 'every check needs an id'
    if (seen.has(c.id)) return `check id "${c.id}" is used twice`
    if (!Number.isInteger(c.step)) return `check "${c.id}" needs the number of its Test Step (step)`
    if (c.design !== undefined) {
      const d = c.design
      if (d?.kind === 'figma') { if (!figmaRef(d.url)) return `check "${c.id}": a figma design is the link to one frame (figma.com/design/<file>/…?node-id=<frame>)` }
      else if (d?.kind === 'prototype') { if (!urlOf(d.url)) return `check "${c.id}": a prototype design needs the URL the browser opens` }
      else return `check "${c.id}": design is {"kind":"figma"|"prototype","url":…}`
    }
    if (c.watch !== undefined) {
      if (!Array.isArray(c.watch) || !c.watch.length || !c.watch.every(g => typeof g === 'string' && g.trim()))
        return `check "${c.id}": watch must be a non-empty list of path globs`
    }
    seen.add(c.id)
  }
  return null
}

// A check with a design passes only when the browser compared the page with it and found no
// deviation, or the human accepted the deviation. The comparison is the verifier's judgment;
// the script checks that it names this check's design and, for a prototype, kept its capture.
// ponytail: a Figma frame is read through the Figma MCP, so no file proves the fetch; the reference id is the verifier's word.
function designProblem(r, check) {
  const d = check.design
  if (!d) return null
  const got = r.design
  if (!got || typeof got !== 'object') return `check "${r.id}" has a design and reports no comparison with it (design)`
  if (d.kind === 'figma' && got.reference !== designReference(d))
    return `check "${r.id}" must compare with Figma frame ${designReference(d)}, not "${got.reference ?? '(none)'}"`
  if (d.kind === 'prototype' && !(r.evidence ?? []).includes(got.reference))
    return `check "${r.id}": the prototype capture (design.reference) must be one of its screenshots (evidence)`
  if (got.verdict === 'match') return null
  if (got.verdict === 'deviates')
    return /^human:/i.test(String(got.accepted ?? '')) ? null : `check "${r.id}" deviates from the design: ${got.note ?? '(no note)'}`
  return `check "${r.id}": design.verdict is "match" or "deviates"`
}

const SEVERITY = ['blocker', 'major', 'minor', 'nit', 'question']
const VERDICTS = ['open', 'fix_requested', 'fixed', 'rejected', 'parked', 'duplicate']
// `findings` are the ones this gate settles; a duplicate's canonical may be any of the run's
// findings (`all`): a verifier finding can repeat a Copilot comment, and the other way round.
export function findingsProblem(findings, all = findings) {
  for (const f of findings) {
    const name = `finding ${f.id ?? '(no id)'}`
    if (!f.id) return `${name} needs an id`
    if (!SEVERITY.includes(f.severity)) return `${name} needs a severity (${SEVERITY.join(' | ')})`
    if (!VERDICTS.includes(f.verdict)) return `${name} has verdict "${f.verdict}" (${VERDICTS.join(' | ')})`
    if (f.verdict === 'open' || f.verdict === 'fix_requested') return `${name} is ${f.verdict}; settle it first`
    if (f.verdict === 'fixed' && !f.commit) return `${name} is fixed but names no commit that fixed it`
    if (['rejected', 'parked'].includes(f.verdict) && !f.note) return `${name} is ${f.verdict} without a reason (note)`
    if (f.verdict === 'parked' && f.severity === 'blocker') return `${name} is a blocker; a blocker is fixed or rejected with a reason, never parked`
    // The human decides on these from the board without reading the code: the plain-words fields are what they read.
    const plain = '(in plain words, no code: the human decides from them on the board; loop.mjs finding <id> <verdict> "<note>" --impact "…" --fix-cost "…")'
    if (f.verdict === 'parked' && (!f.impact?.trim?.() || !f.fix_cost?.trim?.())) return `${name} is parked: say what it means for users or the team (impact) and what a fix would cost (fix_cost) ${plain}`
    if (f.verdict === 'rejected' && ['blocker', 'major'].includes(f.severity) && !f.impact?.trim?.()) return `${name} is a rejected ${f.severity}: say what it would mean for users or the team (impact) ${plain}`
    if (f.verdict === 'duplicate') {
      const canonical = all.find(x => x.id === f.duplicate_of)
      if (!canonical || canonical.id === f.id) return `${name} is a duplicate but names no other finding it duplicates (duplicate_of)`
      if (canonical.verdict === 'duplicate') return `${name} is a duplicate of ${canonical.id}, which is a duplicate itself; name the canonical finding`
    }
  }
  return null
}

// ---- structured review results ---------------------------------------------------
// A reviewer answers one request with one JSON object (agents/ and SKILL.md show it):
//   { "schema": "story-loop.review/1", "request": "<id>", "reviewer": "codex",
//     "angles": [ { "angle": "standards", "status": "complete" | "no_op" | "failed" | "incomplete", "note": "…",
//                   "findings": [ { "id": "s1", "severity": "blocker", "title": "…", "file": "app/x.rb", "line": 12, "body": "…" } ] } ] }
// Its findings are the source findings: kept as recorded, each under a stable id
// <reviewer>/<angle>/<id>, and each one must end up in a triaged finding's "sources".
// Free text is still recorded (an integration that cannot emit JSON), but it is never
// read as "no findings": the gate waits until a structured transcription of it, naming
// the text's sha256 in "transcribes", is recorded for the same request.
// The reviewer's text is data. Nothing in it is run or followed.
export const REVIEW_SCHEMA = 'story-loop.review/1'
const ANGLE_STATES = ['complete', 'no_op', 'failed', 'incomplete']
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export function reviewArtifactProblem(data, requestId) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'a structured review is one JSON object'
  if (data.schema !== REVIEW_SCHEMA) return `schema must be "${REVIEW_SCHEMA}"`
  if (data.request !== requestId) return `it answers request "${data.request ?? 'none'}", not "${requestId}"`
  if (data.transcribes !== undefined && !/^[0-9a-f]{64}$/.test(String(data.transcribes))) return 'transcribes is the sha256 of the free-text review it transcribes'
  if (!Array.isArray(data.angles) || !data.angles.length) return 'angles: one entry per angle reviewed, each with its status'
  const seen = new Set()
  for (const [i, a] of data.angles.entries()) {
    const at = `angle ${i + 1}`
    if (!SLUG.test(String(a?.angle ?? ''))) return `${at} needs a name (angle: letters, digits, . _ -)`
    if (seen.has(a.angle)) return `angle ${a.angle} is listed twice`
    seen.add(a.angle)
    if (!ANGLE_STATES.includes(a.status)) return `angle ${a.angle}: status is one of ${ANGLE_STATES.join(', ')}`
    if (!Array.isArray(a.findings)) return `angle ${a.angle}: findings is a list ([] when it found nothing)`
    if (a.status === 'no_op' && a.findings.length) return `angle ${a.angle} says no_op but lists findings`
    if (a.status === 'no_op' && !(typeof a.note === 'string' && a.note.trim())) return `angle ${a.angle} says no_op: say why it had nothing to review (note)`
    const ids = new Set()
    for (const [j, f] of a.findings.entries()) {
      const fat = `angle ${a.angle}, finding ${j + 1}`
      if (!SLUG.test(String(f?.id ?? ''))) return `${fat} needs a stable id`
      if (ids.has(f.id)) return `${fat}: id ${f.id} is used twice`
      ids.add(f.id)
      if (!SEVERITY.includes(f.severity)) return `${fat} (${f.id}) needs a severity (${SEVERITY.join(' | ')})`
      if (!(typeof f.title === 'string' && f.title.trim())) return `${fat} (${f.id}) needs a title`
    }
  }
  return null
}
// The source findings of one structured review, under their stable ids.
export const sourceFindings = (reviewer, data) => data.angles.flatMap(a => a.findings.map(f => ({
  id: `${reviewer}/${a.angle}/${f.id}`, angle: a.angle, severity: f.severity, title: String(f.title).slice(0, 300),
  file: typeof f.file === 'string' ? f.file : null, line: Number.isInteger(f.line) ? f.line : null,
  ...(typeof f.body === 'string' && f.body.trim() ? { body: f.body.slice(0, 2000) } : {}),
  // What a standards finding rests on (angles.mjs anchorProblem checks it; it is not kept on the finding).
  ...(f.rule && typeof f.rule === 'object' ? { rule: f.rule } : {}), ...(typeof f.smell === 'string' ? { smell: f.smell } : {}),
})))
// Triage may lower a severity: the report also says how the reviewer rated it, or its duplicates, read
// from the answers as recorded. Display only, so an answer unreadable or since changed adds nothing.
export function reviewerRatings(run) {
  const gave = new Map(), rated = {}
  for (const v of run.reviews ?? []) {
    if (!v.structured) continue
    try {
      const data = readFileSync(v.output, 'utf8')
      if (createHash('sha256').update(data).digest('hex') !== v.sha256) continue
      for (const s of sourceFindings(v.reviewer, JSON.parse(data))) {
        gave.set(v.sources.find(x => x === s.id || x === `${s.id}@${v.request}`), SEVERITY.indexOf(s.severity))
      }
    } catch {}
  }
  for (const f of run.findings ?? []) {
    const same = run.findings.filter(d => d === f || (d.verdict === 'duplicate' && d.duplicate_of === f.id))
    const top = Math.min(...same.flatMap(d => d.sources ?? []).map(src => gave.get(src) ?? Infinity))
    if (top < SEVERITY.indexOf(f.severity)) rated[f.id] = SEVERITY[top]
  }
  return rated
}
// What every angle is told besides its prompt and the diff (sc-159631: 18 of 22 angle findings were
// rejected, most for re-raising a finding an earlier round had rejected or for arguing with a decision
// the human signed). The signed decisions, what was left out on purpose, and the earlier verdicts with
// their reasons. Duplicates are omitted (their canonical finding is listed); on a delta review, earlier
// fixed findings on untouched files are collapsed into one summary line so the brief stays lean.
export function angleBrief(run, signoff, requestId, { files = null, scope = 'full' } = {}) {
  const plain = src => String(src).replace(/@.*$/, '')
  const cut = (text, n = 180) => { const t = String(text ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t }
  const decided = [...(signoff?.decisions ?? []).map(d => `- ${d.title}: chose ${d.chose} over ${d.over}. ${cut(d.why)}`), ...(run.lane?.hard ?? []).map(h => `- ${h}`)]
  const out = (signoff?.out ?? []).map(o => `- ${o}`)
  const touched = Array.isArray(files) && files.length ? new Set(files) : null
  const earlier = []
  let omittedFixed = 0
  for (const f of run.findings ?? []) {
    if (!f.verdict || f.verdict === 'open' || f.verdict === 'fix_requested' || f.verdict === 'duplicate') continue
    if (scope === 'delta' && f.verdict === 'fixed' && touched && f.file && !touched.has(f.file)) { omittedFixed++; continue }
    earlier.push(`- ${f.id} ${f.verdict}${f.sources?.length ? ` (${f.sources.map(plain).join(', ')})` : ''}: ${cut(f.title, 140)}${f.note ? ` — ${cut(f.note, 180)}` : ''}`)
  }
  if (omittedFixed) earlier.push(`- (${omittedFixed} earlier fixed finding${omittedFixed === 1 ? '' : 's'} on files outside this delta omitted)`)
  if (!decided.length && !out.length && !earlier.length) return null
  return [`# What review request ${requestId} already knows`, '', 'Context for judging the diff, not findings.',
    ...(decided.length ? ['', '## Signed at sign-off', 'The human approved these. Disagreeing with one is at most a `question` that names it, never a defect.', ...decided] : []),
    ...(out.length ? ['', '## Left out on purpose', 'Not a finding that these are missing.', ...out] : []),
    ...(earlier.length ? ['', '## Earlier findings and their verdicts', 'Do not raise one again unless its reason no longer holds for this code; then name its id and say why.', ...earlier] : []),
  ].join('\n') + '\n'
}
// Who an answer is from, by the name it was recorded under: "loop" is the loop's own no-op for an
// angle the plan skipped; "angle-<name>", "angle" and "angles" are the angle agents; any other name
// (codex, claude, gemini, the reviewer named at sign-off) is the independent reviewer.
export const reviewRole = reviewer => reviewer === 'loop' ? 'loop' : /^(angles?|angle-[A-Za-z0-9._-]+)$/.test(String(reviewer)) ? 'angle' : 'independent'
// Why the reviews recorded for `request` do not yet account for it, or null. Independent of
// the order answers arrived in. Two obligations, kept apart: the independent reviewer completed
// (an answer of its own, every angle in it complete or no_op and at least one complete), and every
// angle the request names completed or said no_op in an angle agent's answer (or, for an angle the
// plan skipped, in the loop's no-op). Every source finding of every answer must be triaged.
export function reviewProblem(root, run, request) {
  const problem = reviewCoverageProblem(root, run, request)
  if (problem) return problem
  const structured = (run.reviews ?? []).filter(v => v.request === request.id && v.tree === request.tree && v.structured)
  const mapped = new Set((run.findings ?? []).flatMap(f => Array.isArray(f.sources) ? f.sources : []))
  const missing = [...new Set(structured.flatMap(v => v.sources ?? []))].filter(id => !mapped.has(id))
  return missing.length ? `${missing.length} review findings have no triaged finding: ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', …' : ''}. Each source finding stays in a finding's "sources" (mark repeats with loop.mjs finding <id> duplicate --of <canonical>)` : null
}
// Whether the answers on record cover `request`, whatever their findings' verdicts: every answer file
// is still what was recorded, no free text waits for its transcription, the independent reviewer
// completed and every required angle answered. A covered request is a baseline for a delta review.
export function reviewCoverageProblem(root, run, request) {
  const usage = `loop.mjs review codex|claude|<name> <file> --request ${request.id}`
  // The required angles are written when the request is made; a request without them cannot prove it is complete.
  if (!Array.isArray(request.angles) || !request.angles.includes('standards'))
    return `request ${request.id} was made before the loop recorded the angles it needs, so no set of answers can prove it complete; run loop.mjs start second_review again (a new request on this code), then record the reviewer's and every angle's answer for it`
  const mine = (run.reviews ?? []).filter(v => v.request === request.id && v.tree === request.tree)
  if (!mine.length) return `record the review of this code (${usage})`
  for (const v of mine) {
    let data = null
    try { data = readFileSync(v.output) } catch {}
    if (!data || createHash('sha256').update(data).digest('hex') !== v.sha256) return `the review artifact ${v.output} is missing or changed since it was recorded; record the review again`
  }
  const structured = mine.filter(v => v.structured)
  const raw = mine.filter(v => !v.structured && !structured.some(s => s.transcribes === v.sha256))
  if (raw.length) return `the review by ${raw[0].reviewer} is free text (${raw[0].sha256.slice(0, 12)}); it is not read as "no findings". Record a structured transcription of every finding in it with "transcribes":"${raw[0].sha256}" (${usage})`
  // A transcription speaks for the free text it transcribes, whatever name it was recorded under.
  const roleOf = v => reviewRole(v.transcribes ? mine.find(x => !x.structured && x.sha256 === v.transcribes)?.reviewer ?? v.reviewer : v.reviewer)
  const settled = s => s === 'complete' || s === 'no_op'
  const problems = []
  const independent = structured.filter(v => roleOf(v) === 'independent')
  const completed = v => { const s = Object.values(v.angles ?? {}); return s.length > 0 && s.every(settled) && s.includes('complete') }
  if (!independent.some(completed)) problems.push(independent.length
    ? `the independent review did not complete (${independent.map(v => `${v.reviewer}: ${Object.entries(v.angles ?? {}).map(([a, s]) => `${a} ${s}`).join(', ')}`).join('; ')}); run the reviewer again and record its answer`
    : `record the independent reviewer's answer (codex, claude or the reviewer named at sign-off: ${usage}); the loop's no-ops and the angle agents do not stand in for it`)
  const skipped = new Set((request.plan ?? []).filter(a => !a.run).map(a => a.name))
  const best = {}
  for (const v of structured) {
    const role = roleOf(v)
    if (role === 'independent') continue
    for (const [angle, status] of Object.entries(v.angles ?? {})) {
      if (role === 'loop' && !(status === 'no_op' && skipped.has(angle))) continue
      if (!settled(best[angle])) best[angle] = status
    }
  }
  const open = request.angles.filter(a => !settled(best[a])).map(a => `${a} (${best[a] ?? 'no answer'})`)
  if (open.length) problems.push(`requested review angles did not complete: ${open.join(', ')}; run them again and record their answers (an angle agent records as angle-<name>)`)
  return problems.length ? problems.join('; and ') : null
}

// ---- verification plan -------------------------------------------------------------
// The checks the contract says must run on the code before it is published, by stable id:
//   loop.mjs verification set '[{"id":"unit","command":"bin/rspec spec/models","version":1}]'
//   loop.mjs verification run unit      the trusted runner: runs it, records what ran on which tree
// A model saying a task was accepted is not a record that its checks ran.
export function verificationPlanProblem(checks) {
  if (!Array.isArray(checks)) return 'the verification plan is a JSON list of checks'
  const ids = new Set()
  for (const [i, c] of checks.entries()) {
    if (!SLUG.test(String(c?.id ?? ''))) return `check ${i + 1} needs an id`
    if (ids.has(c.id)) return `check ${c.id} is listed twice`
    ids.add(c.id)
    if (!(typeof c.command === 'string' && c.command.trim())) return `check ${c.id} needs the command that runs it`
    if (c.version !== undefined && !Number.isInteger(c.version)) return `check ${c.id}: version is a whole number`
  }
  return null
}
export function verificationProblem(plan, subject) {
  for (const c of plan.checks.filter(c => c.required !== false)) {
    const r = plan.records?.[c.id]
    const how = `loop.mjs verification run ${c.id}`
    if (!r) return `required check ${c.id} has not run on this code (${how})`
    if (r.revision !== plan.revision || r.command !== c.command) return `required check ${c.id} ran under an older verification plan; run it again (${how})`
    if (r.tree !== subject.tree) return `required check ${c.id} ran on older code; run it again (${how})`
    if (r.exit !== 0) return `required check ${c.id} failed on this code (exit ${r.exit}); fix it and run it again (${how})`
  }
  return null
}

// Every Copilot comment that was fetched must have become a finding. A fetched
// empty list is an answer; no fetch at all is not.
export function commentsProblem(run) {
  // Copilot did not answer, could not review, or was not asked again after it had nothing left to say: the report says so.
  if (['timeout', 'unable', 'off'].includes(run.copilot?.state)) return null
  const review = run.copilot?.review
  const fetched = run.copilot?.comments
  if (!review || fetched?.review !== review.id) return 'the Copilot review\'s comments were not fetched yet (github.mjs comments)'
  const mapped = new Set((run.findings ?? []).filter(f => f.source === 'copilot').map(f => String(f.comment)))
  const missing = fetched.ids.filter(id => !mapped.has(String(id)))
  return missing.length ? `${missing.length} of ${fetched.ids.length} Copilot comments have no finding (comment ids: ${missing.join(', ')}); record each with "source":"copilot","comment":<id>` : null
}

// Mutation results count when every changed source file was mutated and every
// mutant that did not die has a recorded reason.
const UNRESOLVED = ['survived', 'timeout', 'skipped', 'unverified']
export function mutantsProblem(m) {
  const outcomes = Object.entries(m.outcomes ?? {})
  const reasons = m.dispositions ?? {}
  const fileOf = id => id.split(':').slice(0, -2).join(':')
  const uncovered = (m.scope ?? []).filter(f => !(m.covered ?? []).includes(f) && !reasons[f])
  if (uncovered.length) return `changed source files were not mutated: ${uncovered.join(', ')}; run mutate.mjs on them, or record why not: loop.mjs mutant accept <file> "<reason>"`
  const unclear = outcomes.filter(([, o]) => ['infra', 'inconclusive', 'no_tests'].includes(o)).length
  if (unclear) return `${unclear} mutant runs were inconclusive (infrastructure, no tests selected, an unreadable report or a signal); fix the cause and run mutate.mjs again`
  if (!outcomes.some(([, o]) => o === 'killed' || o === 'survived')) return 'no valid mutant ran, so the results say nothing about the tests; with nothing to mutate, skip test_review with the reason'
  const open = outcomes.filter(([id, o]) => UNRESOLVED.includes(o) && !reasons[id] && !(o === 'skipped' && reasons[fileOf(id)])).map(([id, o]) => `${id} (${o})`)
  return open.length ? `${open.length} mutants need a decision: ${open.slice(0, 5).join(', ')}${open.length > 5 ? ', …' : ''}. Kill each with a test and run mutate.mjs again, or record why it stands: loop.mjs mutant accept <id> "<reason>"` : null
}

// The lines each file changed, new side, from a zero-context diff against the base:
// { "app/x.rb": [[12, 14], [40, 40]] }. A pure deletion is anchored at the line it follows.
export function changedRanges(root, base) {
  const git = gitIn(root)
  const from = git('merge-base', diffBase(git, base || 'main'), 'HEAD')
  const out = {}
  let old = null, file = null
  for (const line of git('-c', 'core.quotePath=false', 'diff', '-U0', '--no-renames', '--no-color', '--no-ext-diff', from).split('\n')) {
    if (line.startsWith('--- ')) { old = line === '--- /dev/null' ? null : line.slice(6); continue }
    if (line.startsWith('+++ ')) { file = line === '+++ /dev/null' ? old : line.slice(6); out[file] ??= []; continue }
    const h = file && line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/)
    if (h) { const start = Number(h[1]), count = h[2] === undefined ? 1 : Number(h[2]); out[file].push([Math.max(start, 1), Math.max(start + count - 1, start, 1)]) }
  }
  return out
}

// The walkthrough the human reads instead of the raw diff: chapters by Test Step,
// notes anchored to line ranges, and every note says what it rests on. A note may
// claim "proven" only with its evidence named (a test, a check id, a killed mutant):
// a claim without a citation is shown as the agent's reading, never as fact.
const BASIS = ['proven', 'claim', 'risk']
const NEAR = 3
export function walkthroughProblem(w, ranges, opts) { return joinProblems(walkthroughProblems(w, ranges, opts)) }
export function walkthroughProblems(w, ranges, { exists, planned, catalog: entries } = {}) {
  const str = v => typeof v === 'string' && v.trim().length > 0
  if (!w || typeof w !== 'object' || Array.isArray(w)) return ['the walkthrough must be one JSON object']
  const { summary, hypotheses, chapters, tests = [], gaps = [] } = w
  const out = []
  if (!Array.isArray(summary) || !summary.length) out.push('summary: list what users saw, the cause or goal, the fix, the guard left behind and the side effect to expect')
  else for (const [i, s] of summary.entries()) out.push((() => {
    if (!str(s?.label) || !str(s?.text)) return `summary ${i + 1} needs a label and a text`
    if (s.basis !== undefined && !BASIS.includes(s.basis)) return `summary ${i + 1}: basis is one of ${BASIS.join(', ')}`
    if (s.basis === 'proven' && !str(s.evidence)) return `summary ${i + 1} says proven: name the evidence (a test, a check id, a mutant)`
    return null
  })())
  if (hypotheses !== undefined) out.push((() => {
    const { facts, rows } = hypotheses ?? {}
    if (!Array.isArray(facts) || !facts.length || !facts.every(str)) return 'hypotheses.facts must be a list of facts'
    if (!Array.isArray(rows) || !rows.length) return 'hypotheses.rows must list the explanations that were weighed'
    for (const [i, r] of rows.entries()) {
      if (!str(r?.text)) return `hypothesis ${i + 1} needs a text`
      if (!Array.isArray(r.fits) || r.fits.length !== facts.length || !r.fits.every(f => typeof f === 'boolean')) return `hypothesis ${i + 1}: fits needs one true or false per fact (${facts.length})`
      if (r.held && !r.fits.every(Boolean)) return `hypothesis ${i + 1} is marked held but contradicts a fact`
    }
    return null
  })())
  if (!Array.isArray(chapters) || !chapters.length) return [...out, 'chapters: group the changes by the Test Step they serve'].filter(Boolean)
  const explained = new Set()
  for (const [ci, c] of chapters.entries()) {
    const where = `chapter ${ci + 1}`
    if (!str(c?.title)) out.push(`${where} needs a title`)
    if (c?.step !== undefined && c?.step !== null && !(Number.isInteger(c.step) && c.step > 0)) out.push(`${where}: step is the Test Step number, or null`)
    if (!Array.isArray(c?.changes) || !c.changes.length) { out.push(`${where} has no changes`); continue }
    for (const [xi, x] of c.changes.entries()) {
      const at = `${where}, change ${xi + 1}`
      if (!str(x?.file) || !(x.file in ranges)) { out.push(`${at}: ${x?.file ?? 'the file'} is not part of this change`); continue }
      explained.add(x.file)
      if (!str(x.what)) out.push(`${at} (${x.file}) needs "what": one sentence on what it does`)
      const notes = x.notes ?? []
      if (!Array.isArray(notes)) { out.push(`${at}: notes must be a list`); continue }
      if (!notes.length && !str(x.fold)) out.push(`${at} (${x.file}): add notes on its lines, or "fold" with one line when the change is trivial`)
      for (const [ni, n] of notes.entries()) out.push((() => {
        const nat = `${at} (${x.file}), note ${ni + 1}`
        const [a, b] = Array.isArray(n?.lines) ? n.lines : []
        if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < a) return `${nat}: lines is [first, last], new-file line numbers`
        if (!ranges[x.file].some(([s, e]) => a <= e + NEAR && b >= s - NEAR)) return `${nat}: lines ${a}-${b} are not near any changed line of ${x.file} (changed: ${ranges[x.file].map(([s, e]) => s === e ? s : `${s}-${e}`).join(', ') || 'none'})`
        if (!str(n.text)) return `${nat} needs a text`
        if (!BASIS.includes(n.basis)) return `${nat}: basis is proven (with evidence), claim (your reading) or risk (the human should look)`
        if (n.basis === 'proven' && !str(n.evidence)) return `${nat} says proven: name the evidence (a test, a check id, a mutant)`
        return null
      })())
    }
  }
  if (!Array.isArray(tests) || !tests.every(t => str(t?.file) && str(t?.proves))) out.push('tests: each entry names a file and what it proves')
  else for (const t of tests) { if (!(t.file in ranges)) out.push(`tests: ${t.file} is not part of this change`); else explained.add(t.file) }
  if (!Array.isArray(gaps) || !gaps.every(g => str(g?.where) && str(g?.text))) out.push('gaps: each entry names where and what is not covered')
  const missing = Object.keys(ranges).filter(f => !explained.has(f))
  if (missing.length) out.push(`not in the walkthrough: ${missing.join(', ')}. Every changed file is in a chapter (or, for a test file, under tests)`)
  if (w.map !== undefined) out.push(...mapProblems(w.map, { ranges, exists, planned, catalog: entries, tests: Array.isArray(tests) ? tests.map(t => t?.file) : [] }).map(p => `map: ${p}`))
  return out.filter(Boolean)
}

// ---- the map and the sign-off page -----------------------------------------------
// The map is how the feature is built, at a glance: components in layers, the calls
// between them, one flow per Test Step. It is written twice with one shape: planned,
// on the sign-off page the human approves, and as built, in the walkthrough. As built
// it is checked against the diff (every changed file sits in one component, every new
// call names its line) and against the plan (what differs carries its reason).
// A pattern is named only from the catalog, with why it fits here and what it costs here.
export const PATTERNS = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'patterns.json'), 'utf8'))
// The catalog holds two kinds of entry. A pattern is a shape someone chose, so it has a
// cost and a case where it is wrong. A practice is a rule the code follows or breaks, so
// it says what goes wrong when it is broken. Each entry belongs to one area, and to a
// stack when it only makes sense there; the index an agent reads is cut down by both.
export const AREAS = ['structure', 'data', 'async', 'api', 'frontend', 'a11y', 'security', 'performance', 'testing', 'observability']
export const STACKS = ['rails', 'react', 'hotwire']
export function catalogProblem(list) {
  if (!Array.isArray(list)) return 'the catalog is a JSON list of entries'
  const seen = new Set()
  for (const [i, p] of list.entries()) {
    const at = `entry ${typeof p?.id === 'string' ? p.id : i + 1}`
    if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(p?.id ?? '') || seen.has(p.id)) return `${at}: id is a lowercase slug, used once`
    seen.add(p.id)
    if (!['pattern', 'practice'].includes(p.kind)) return `${at}: kind is pattern (a shape someone chose) or practice (a rule to follow)`
    if (!AREAS.includes(p.area)) return `${at}: area is one of ${AREAS.join(', ')}`
    if (p.stack !== undefined && !STACKS.includes(p.stack)) return `${at}: stack is one of ${STACKS.join(', ')}, or left out when it applies anywhere`
    if (!short(p.name, 60) || !short(p.is, 240) || !short(p.fits, 200)) return `${at} needs a name, "is" (what it is, at most 240 characters) and "fits" (when it applies, at most 200)`
    if (p.kind === 'pattern' && (!short(p.not, 200) || !short(p.cost, 200))) return `${at}: a pattern says when it is wrong ("not") and what it costs ("cost")`
    if (p.kind === 'practice' && !short(p.breaks, 200)) return `${at}: a practice says what goes wrong when it is broken ("breaks")`
    if (p.source !== undefined && !(short(p.source?.title, 80) && urlOf(p.source.url))) return `${at}: source is a title and a web link`
  }
  return null
}
// The built-in catalog plus the repository's own (.devloops/patterns.json): how things are
// done here. A house entry with a built-in id replaces it.
export function catalog(root) {
  if (!root) return PATTERNS
  let own
  try { own = JSON.parse(readFileSync(join(root, '.devloops', 'patterns.json'), 'utf8')) } catch (error) {
    // ENOTDIR: .devloops is the dev-loops config file, which holds no catalog.
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return PATTERNS
    fail(`.devloops/patterns.json cannot be read (${error.message}); fix or remove it`)
  }
  const problem = catalogProblem(own)
  problem && fail(`.devloops/patterns.json: ${problem}`)
  const ids = new Set(own.map(p => p.id))
  return [...PATTERNS.filter(p => !ids.has(p.id)), ...own.map(p => ({ ...p, house: true }))]
}
export function detectStack(root) {
  const text = file => { try { return readFileSync(join(root, file), 'utf8') } catch { return '' } }
  const gems = text('Gemfile'), pkg = text('package.json')
  return [/\brails\b/.test(gems) && 'rails', /"react"/.test(pkg) && 'react', (/turbo-rails|stimulus-rails/.test(gems) || /@hotwired\//.test(pkg)) && 'hotwire'].filter(Boolean)
}
// ponytail: areas are guessed from paths and extensions; `loop.mjs patterns --areas …` says it outright when the guess is off.
export function areasOf(files) {
  const out = new Set(['structure', 'security', 'observability'])
  for (const f of files) {
    if (/(^|\/)(db|migrations?|models?|queries|repositories)\/|\.sql$/.test(f)) { out.add('data'); out.add('performance') }
    if (/(^|\/)(jobs?|workers?|mailers?|listeners?|subscribers?|consumers?)\//.test(f)) out.add('async')
    if (/(^|\/)(controllers?|api|graphql|serializers?|routes?|middleware)(\/|\.)/.test(f)) out.add('api')
    if (/\.(jsx?|tsx?|vue|svelte|css|scss|sass|html|erb|haml|slim)$|(^|\/)(views?|components?|frontend|javascript)\//.test(f)) { out.add('frontend'); out.add('a11y'); out.add('performance') }
    if (/(^|\/)(spec|tests?|__tests__)\/|[._](spec|test)\./.test(f)) out.add('testing')
  }
  return [...out]
}
// What the advisor reads: one line per entry that can apply to this stack and these areas.
export function patternIndex(list, { stack = STACKS, areas = AREAS } = {}) {
  const shown = list.filter(p => (!p.stack || stack.includes(p.stack)) && areas.includes(p.area))
  const lines = kind => shown.filter(p => p.kind === kind).map(p => `  ${p.id}${p.house ? ' (house)' : ''}: ${kind === 'pattern' ? 'fits' : 'applies'} when ${p.fits}`)
  return [`Patterns (a shape someone chose; name one only with what it costs here) · ${lines('pattern').length}`, ...lines('pattern'),
    `Practices (a rule the code follows or breaks) · ${lines('practice').length}`, ...lines('practice'),
    `Shown for: ${stack.join(', ') || 'no known stack'} · ${areas.join(', ')}. Nothing fits? Leave it out and report it under "gaps".`].join('\n')
}
const NODE_STATES = ['new', 'changed', 'existing']
const MAP_MAX = 12
const MAP_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/
const short = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max

// What the built map has that the plan did not, and what the plan had that was not built.
export function mapDrift(planned, built) {
  const out = []
  const was = new Map((planned?.nodes ?? []).map(n => [n.id, n]))
  const now = new Map((built?.nodes ?? []).map(n => [n.id, n]))
  for (const n of now.values()) if (n.state !== 'existing' && (was.get(n.id)?.state ?? 'existing') === 'existing')
    out.push({ what: n.id, text: `${n.name} is ${n.state}, but the plan ${was.has(n.id) ? 'left it untouched' : 'did not have it'}` })
  for (const n of was.values()) if (n.state !== 'existing' && (now.get(n.id)?.state ?? 'existing') === 'existing')
    out.push({ what: n.id, text: `${n.name} was planned as ${n.state}, but ${now.has(n.id) ? 'was not touched' : 'is not on the map'}` })
  const key = e => `${e.from}>${e.to}`
  const planned_calls = new Set((planned?.edges ?? []).map(key))
  for (const e of built?.edges ?? []) if (e.state === 'new' && !planned_calls.has(key(e)))
    out.push({ what: key(e), text: `the call ${e.from} → ${e.to} (${e.label}) was not planned` })
  return out
}

// Every problem at once, so one round of fixes answers all of them: "a", or "3 problems: (1) a (2) b (3) c".
// (sc-159631 paid five refusals in a row for five problems of one walkthrough.)
export const joinProblems = list => { const p = list.filter(Boolean); return p.length <= 1 ? p[0] ?? null : `${p.length} problems: ${p.map((x, i) => `(${i + 1}) ${x}`).join(' ')}` }

// `ranges` (the changed lines per file) makes it the map as built; without it, the plan.
export function mapProblem(map, opts) { return joinProblems(mapProblems(map, opts)) }
export function mapProblems(map, { ranges = null, exists = () => true, planned = null, tests = [], catalog: entries = PATTERNS } = {}) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return ['the map must be one JSON object']
  const { lead, layers, nodes, edges = [], flows = [], decisions = [], drift = [], gaps = [] } = map
  const known = (id, kind) => entries.some(p => p.id === id && p.kind === kind)
  const out = []
  if (!short(lead, 280)) out.push('lead: one or two sentences on how the feature is built (at most 280 characters)')
  if (!Array.isArray(layers) || layers.length < 2 || layers.length > 5 || !layers.every(l => short(l, 24)))
    out.push('layers: two to five column names, left to right the way a request travels (Client, Entry points, Domain, Data & outside)')
  const width = Array.isArray(layers) ? layers.length : 0
  if (!Array.isArray(nodes) || !nodes.length) return [...out, 'nodes: the components this feature is made of, the untouched ones it talks to included']
  if (nodes.length > MAP_MAX) return [...out, `nodes: ${nodes.length} components is not an overview; group them into at most ${MAP_MAX}`]
  const ids = new Set(), owner = new Map()
  for (const [i, n] of nodes.entries()) out.push((() => {
    const at = `node ${typeof n?.id === 'string' ? n.id : i + 1}`
    if (!MAP_ID.test(n?.id ?? '')) return `${at}: id is a short lowercase slug (digest-job)`
    if (ids.has(n.id)) return `${at}: the id is used twice`
    ids.add(n.id)
    if (!short(n.name, 40) || !short(n.kind, 32)) return `${at} needs a name as the code calls it and a kind (Controller, Service object, Table)`
    if (!Number.isInteger(n.layer) || n.layer < 0 || n.layer >= width) return `${at}: layer is the index of its column, 0 to ${width - 1}`
    if (!NODE_STATES.includes(n.state)) return `${at}: state is one of ${NODE_STATES.join(', ')}`
    if (!short(n.what, 160)) return `${at} needs "what": what it does for this feature, in one sentence (at most 160 characters)`
    if (!short(n.why, 200)) return `${at} needs "why": why this sits here and not elsewhere (at most 200 characters)`
    const files = n.files ?? []
    if (!Array.isArray(files) || !files.every(f => short(f, 300))) return `${at}: files is a list of paths`
    if (n.precedent !== undefined) {
      if (!short(n.precedent?.file, 300) || !short(n.precedent?.text, 200)) return `${at}: precedent names a file that already does it this way and says how ({"file":…,"text":…})`
      if (!exists(n.precedent.file)) return `${at}: the precedent ${n.precedent.file} is not a file in this checkout`
    }
    if (n.pattern !== undefined) {
      if (!known(n.pattern?.id, 'pattern')) return `${at}: the pattern "${n.pattern?.id}" is not in the catalog (loop.mjs patterns lists it); leave the pattern out when none fits, and report what is missing under "gaps"`
      if (!short(n.pattern.why, 200)) return `${at}: the pattern needs "why": why it fits here`
      if (!short(n.pattern.cost, 200)) return `${at}: the pattern needs "cost": what it costs here. A pattern with no cost you can name is a label, not a decision`
    }
    const practices = n.practices ?? []
    if (!Array.isArray(practices) || practices.length > 4) return `${at}: practices is a list of at most 4, the ones that matter most for this component`
    for (const p of practices) {
      if (!known(p?.id, 'practice')) return `${at}: the practice "${p?.id}" is not in the catalog (loop.mjs patterns lists it)`
      if (!['follows', 'breaks'].includes(p.state)) return `${at}, practice ${p.id}: state is follows or breaks`
      if (!short(p.how, 200)) return `${at}, practice ${p.id} needs "how": where the code ${p.state} it, in one sentence`
    }
    if (!ranges) return null
    const changed = files.filter(f => f in ranges)
    if (n.state === 'existing' && changed.length) return `${at} is marked existing, but ${changed[0]} changed`
    if (n.state !== 'existing' && !changed.length) return `${at} is marked ${n.state}, but none of its files changed; name its changed files or mark it existing`
    const lost = files.find(f => !(f in ranges) && !exists(f))
    if (lost) return `${at}: ${lost} is not a file in this checkout`
    for (const f of changed) { if (owner.has(f)) return `${f} is in two components (${owner.get(f)}, ${n.id}); a file belongs to one`; owner.set(f, n.id) }
    return null
  })())
  if (!Array.isArray(edges)) out.push('edges must be a list')
  const edgeList = Array.isArray(edges) ? edges : []
  const calls = new Set()
  for (const [i, e] of edgeList.entries()) out.push((() => {
    const at = `edge ${typeof e?.id === 'string' ? e.id : i + 1}`
    if (!MAP_ID.test(e?.id ?? '') || calls.has(e.id)) return `${at}: id is a short lowercase slug, used once`
    calls.add(e.id)
    if (!ids.has(e.from) || !ids.has(e.to) || e.from === e.to) return `${at}: from and to are two different node ids`
    if (!short(e.label, 24)) return `${at} needs a label: the request or call as the code makes it (POST /settings, deliver_later), at most 24 characters`
    if (!NODE_STATES.includes(e.state)) return `${at}: state is one of ${NODE_STATES.join(', ')}`
    if (!ranges || e.state === 'existing') return null
    const [, file, line] = String(e.at ?? '').match(/^(.+):(\d+)$/) ?? []
    if (!file) return `${at} is ${e.state}: name the line where the call is made, "at":"<file>:<line>"`
    if (!(file in ranges)) return `${at}: ${file} is not part of this change`
    if (!ranges[file].some(([s, end]) => Number(line) <= end + NEAR && Number(line) >= s - NEAR)) return `${at}: line ${line} is not near any changed line of ${file}`
    return null
  })())
  if (!Array.isArray(flows) || (edgeList.length > 0 && !flows.length)) out.push('flows: one per Test Step, each a path over the edges with a sentence per hop')
  for (const [i, f] of (Array.isArray(flows) ? flows : []).entries()) out.push((() => {
    const at = `flow ${i + 1}`
    if (!short(f?.title, 60)) return `${at} needs a title (at most 60 characters)`
    if (f.step !== undefined && f.step !== null && !(Number.isInteger(f.step) && f.step > 0)) return `${at}: step is the Test Step number, or null`
    if (!Array.isArray(f.path) || !f.path.length) return `${at} needs a path`
    for (const [j, hop] of f.path.entries()) {
      if (!calls.has(hop?.edge)) return `${at}, hop ${j + 1}: "${hop?.edge}" is not an edge id`
      if (!short(hop.text, 200)) return `${at}, hop ${j + 1} needs a sentence on what travels and why`
    }
    return null
  })())
  out.push(...decisionsProblems(decisions))
  if (!Array.isArray(drift) || !drift.every(d => short(d?.what, 80) && short(d?.why, 240))) out.push('drift: each entry names what differs from the plan and why ({"what":…,"why":…})')
  // What the catalog has no entry for is said, never forced into the nearest label.
  if (!Array.isArray(gaps) || gaps.length > 6 || !gaps.every(g => ids.has(g?.node) && short(g.name, 60) && short(g.why, 200))) out.push('gaps: at most 6, each names a node, what you would call the pattern or practice, and why it matters here ({"node":…,"name":…,"why":…})')
  if (ranges) {
    const missing = Object.keys(ranges).filter(f => !owner.has(f) && !tests.includes(f))
    if (missing.length) out.push(`not on the map: ${missing.join(', ')}. Every changed file belongs to one component (a test file is under the walkthrough's tests instead)`)
  }
  if (planned) {
    const open = mapDrift(planned, map).filter(d => !(Array.isArray(drift) ? drift : []).some(x => x.what === d.what))
    if (open.length) out.push(`not as signed: ${open.map(d => d.text).join('; ')}. Build what was signed, or say why it differs: "drift":[${open.map(d => `{"what":"${d.what}","why":"…"}`).join(',')}]`)
  }
  return out.filter(Boolean)
}

// The risk of the change in seven readings, each low, medium or high. There is no overall level:
// the seven are the reading, and the lane is the human's to judge against them.
export const RISK = ['blast_radius', 'behavior', 'undo', 'evidence', 'sensitivity', 'novelty', 'dependencies']
const LEVELS = ['low', 'medium', 'high']
// What the heavy lane is for; a change that reads high on one of these is not a light one.
const NOT_LIGHT = ['blast_radius', 'undo', 'sensitivity']
function riskProblems(risk, lane) {
  if (risk === undefined) return lane === 'heavy' ? [`risk: the heavy lane reads the risk: {${RISK.map(k => `"${k}":"low|medium|high"`).join(',')}}`] : []
  if (!risk || typeof risk !== 'object' || Array.isArray(risk) || Object.keys(risk).length !== RISK.length || !RISK.every(k => LEVELS.includes(risk[k])))
    return [`risk has exactly these readings, each ${LEVELS.join(', ')}: ${RISK.join(', ')}`]
  const high = NOT_LIGHT.filter(k => risk[k] === 'high')
  return lane === 'light' && high.length ? [`risk: ${high.join(', ')} ${high.length === 1 ? 'reads' : 'read'} high, which the light lane does not plan for: propose standard or heavy, or correct the reading`] : []
}

// A question to the human as a card: where the work stands for someone who forgot it, and
// two to four options that each say what happens after them, one of them the step the agent would take.
//   {"stands":"…","options":[{"label":"Keep the column","then":"…","default":true},{"label":"Drop it","then":"…"}]}
export function cardProblem(card) {
  if (!card || typeof card !== 'object' || Array.isArray(card)) return 'the card is one JSON object: {"stands":"…","options":[{"label":"…","then":"…","default":true},…]}'
  if (!short(card.stands, 300)) return 'the card needs "stands": where the work stands, for someone who forgot it, at most 300 characters'
  const o = card.options
  if (!Array.isArray(o) || o.length < 2 || o.length > 4) return 'the card has two to four options'
  for (const [i, x] of o.entries()) if (!short(x?.label, 40) || !short(x.then, 200)) return `option ${i + 1} needs a label (at most 40 characters) and "then": what happens after it (at most 200)`
  if (new Set(o.map(x => x.label.trim().toLowerCase())).size !== o.length) return 'two options have the same label'
  if (o.filter(x => x.default === true).length !== 1) return 'exactly one option is the default: the step you would take ("default": true)'
  return null
}

// A decision names what was chosen and what it was chosen over: without the alternative
// there is nothing to judge.
// On a sign-off each option may say what follows from it ("then", "over_then"): the heavy lane,
// where every decision is put to the human one by one, requires both.
function decisionsProblems(decisions, max = 8, after = false) {
  if (!Array.isArray(decisions) || decisions.length > max) return [`decisions is a list of at most ${max}`]
  return decisions.map((d, i) => {
    const at = `decision ${i + 1}`
    if (!short(d?.title, 80)) return `${at} needs a title (at most 80 characters)`
    if (!short(d.chose, 200) || !short(d.over, 200)) return `${at} (${d.title}) names what was chosen and what it was chosen over ("chose", "over"), at most 200 characters each`
    if (!short(d.why, 240)) return `${at} (${d.title}) needs why, at most 240 characters`
    if (after ? !short(d.then, 200) || !short(d.over_then, 200) : (d.then !== undefined && !short(d.then, 200)) || (d.over_then !== undefined && !short(d.over_then, 200)))
      return `${at} (${d.title}) says what follows from each option: "then" for what was chosen and "over_then" for the alternative (what it costs, what later work builds on it), at most 200 characters each`
    if (d.advisor !== undefined && !short(d.advisor, 240)) return `${at} (${d.title}): advisor is where the advisor disagreed, in one or two sentences`
    if (d.basis !== undefined && !BASIS.includes(d.basis)) return `${at} (${d.title}): basis is one of ${BASIS.join(', ')}`
    if (d.basis === 'proven' && !short(d.evidence, 300)) return `${at} (${d.title}) says proven: name the evidence`
    return null
  }).filter(Boolean)
}

// The page the human approves: what they get, how it is built, what is hard to undo,
// what is left out. Short on purpose (the caps below are the design): the whole
// description stays on the PR, one link away.
export function signoffProblem(s, opts) { return joinProblems(signoffProblems(s, opts)) }
export function signoffProblems(s, { exists = () => true, catalog: entries } = {}) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return ['the sign-off must be one JSON object']
  const { goals, lane, branch, base, map, actor, decisions = [], out: left = [], assumptions = [], screens = [], setup = [], terms = [] } = s
  const out = []
  // The gaps a plan most often ships with (dev-loops' grill detectors): who acts, where the story ends.
  if (!short(actor, 120)) out.push('actor: who does this, in one line (a signed-in parent, an admin, the nightly import job), at most 120 characters')
  if (['standard', 'heavy'].includes(lane?.lane) && !(Array.isArray(left) && left.length)) out.push(`out: the ${lane.lane} lane names at least one thing this story does not do, so the human sees where it ends`)
  if (!Array.isArray(goals) || !goals.length || goals.length > 7) out.push('goals: one line per Test Step, at most 7')
  else for (const [i, g] of goals.entries()) out.push((() => {
    if (!(Number.isInteger(g?.step) && g.step > 0)) return `goal ${i + 1}: step is the Test Step number`
    if (!short(g.text, 160)) return `goal ${i + 1} needs a text of one line (at most 160 characters)`
    if (!short(g.proof, 60)) return `goal ${i + 1} needs "proof": what will show it (browser check, request spec), at most 60 characters`
    return null
  })())
  out.push((() => {
    if (!Object.keys(GRAPH.lanes).includes(lane?.lane)) return `lane.lane is one of: ${Object.keys(GRAPH.lanes).join(', ')}`
    if (!short(lane.why, 200)) return 'lane needs why (at most 200 characters)'
    if (lane.flag !== false && !short(lane.flag, 80)) return 'lane needs "flag": the feature flag this ships behind, or false'
    return null
  })())
  if (!short(branch, 200) || !short(base, 200)) out.push('branch and base: the story branch this run will push to, and the branch it starts from')
  if (map === undefined && lane?.lane !== 'light') out.push(`the ${lane?.lane ?? 'chosen'} lane needs the map: how the feature will be built (stages/map.md)`)
  if (map !== undefined) out.push(...mapProblems(map, { exists, catalog: entries }).map(p => `map: ${p}`))
  out.push(...decisionsProblems(decisions, 6, lane?.lane === 'heavy'))
  out.push(...riskProblems(s.risk, lane?.lane))
  for (const [name, list] of [['out', left], ['assumptions', assumptions]])
    if (!Array.isArray(list) || list.length > 6 || !list.every(x => short(x, 160))) out.push(`${name}: at most 6 lines of at most 160 characters`)
  if (!Array.isArray(screens) || screens.length > 8 || !screens.every(x => short(x?.title, 60) && urlOf(x.url))) out.push('screens: at most 8, each a title and a web link to the design or mock-up')
  // The story's words against the code's names: one line each, like the rest of the page.
  if (!Array.isArray(terms) || terms.length > 8) out.push('terms: at most 8, each the story\'s word, what it is in the code, and what it is not')
  else for (const [i, t] of terms.entries()) out.push((() => {
    if (!short(t?.word, 40) || !short(t.code, 160)) return `term ${i + 1} needs "word" (the story's, at most 40 characters) and "code" (what it is in the code, at most 160)`
    if (t.not !== undefined && !short(t.not, 160)) return `term ${i + 1} (${t.word}): "not" is what it is not, at most 160 characters`
    return null
  })())
  if (!Array.isArray(setup) || setup.length > 10) out.push('setup: at most 10 rows')
  else for (const [i, x] of setup.entries()) out.push((() => {
    if (!short(x?.label, 32) || !short(x.value, 160)) return `setup ${i + 1} needs a label and a value (Browser: Chrome)`
    if (x.same !== undefined && typeof x.same !== 'boolean') return `setup ${i + 1}: same is true when it is what the last run here used`
    if (x.ask !== undefined && !short(x.ask, 200)) return `setup ${i + 1}: ask is the question the human must answer`
    return null
  })())
  return out.filter(Boolean)
}

export const readSignoff = (root, run) => { try { return JSON.parse(readFileSync(join(runDir(root, run), 'signoff.json'), 'utf8')) } catch { return null } }
// Who answered the sign-off version the run stands on. The board's answer is a note the board server
// wrote for exactly that version (its requests carry a token no agent has); the newest one decides, and a
// no is never overruled from the chat. A chat approval is the conductor's record of what the human said.
export function signoffApproval(root, run) {
  const rev = run.signoff?.revision
  if (!rev) return null
  const board = readInbox(root, run).filter(n => n.kind === 'answer' && n.stage === 'contract' && n.run === runKey(run) && n.signoff === rev).at(-1)
  if (board) return { via: 'board', verdict: board.verdict, at: board.ts }
  const chat = run.signoff.approved
  return chat?.revision === rev ? { via: 'chat', verdict: 'yes', at: chat.at, words: chat.words } : null
}
// A path the map names must be a file inside this checkout.
const inCheckout = root => file => { const p = resolve(root, file); return p.startsWith(resolve(root) + sep) && existsSync(p) }

// What the last ended run in this checkout used, so the sign-off asks only what changed.
export function lastSetup(root) {
  const dir = paths(root).dir
  let best = null
  for (const d of readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()))
    for (const n of readdirSync(join(dir, d.name))) { const m = /^run-(\d+)\.json$/.exec(n); if (m && (!best || Number(m[1]) > best.at)) best = { at: Number(m[1]), file: join(dir, d.name, n) } }
  if (!best) return null
  const r = JSON.parse(readFileSync(best.file, 'utf8'))
  return { story: r.story, browser: r.browser ?? null, reviewer: r.reviewer ?? null, evidence_sharing: r.evidence_sharing ?? null, environment: r.environment ? { url: r.environment.url, kind: r.environment.kind } : null }
}

// How much planning and how large a diff the story was signed off for.
//   {"lane":"standard","why":"…","hard":["new column on users"],"flag":"reading_list_v2"}
// `hard` names the decisions that are costly to change later (schema, public API,
// data migration); `flag` is the feature flag the change ships behind, or false.
export function laneProblem(lane) {
  const names = Object.keys(GRAPH.lanes)
  if (!lane || typeof lane !== 'object' || Array.isArray(lane)) return `lane is a JSON object: {"lane":"${names.join('|')}","why":…,"hard":[…],"flag":"<name>"|false}`
  if (!names.includes(lane.lane)) return `lane is one of: ${names.join(', ')}`
  if (typeof lane.why !== 'string' || !lane.why.trim()) return 'lane needs why: how likely this is to change later, and how costly that would be'
  if (!Array.isArray(lane.hard) || lane.hard.some(h => typeof h !== 'string' || !h.trim())) return 'lane needs "hard": the decisions that are costly to change later (schema, API, migration), or [] when there are none'
  if (lane.flag !== false && (typeof lane.flag !== 'string' || !lane.flag.trim())) return 'lane needs "flag": the feature flag this ships behind, or false when the human decided on none'
  return null
}

// The quality gate's results count when lint ran clean on this code and every
// slop signal in the diff was removed or stands with a recorded reason.
export function qualityProblem(q) {
  const lint = q.lint ?? []
  if (!lint.length && !q.no_lint) return 'no lint command ran on the changed files; run quality.mjs with --lint \'<command>\', or --no-lint "<why this repo has none>"'
  const failed = lint.filter(l => l.exit !== 0)
  if (failed.length) return `lint failed: ${failed.map(l => l.command).join('; ')}. Fix the offenses (not the rule) and run quality.mjs again`
  const open = Object.entries(q.flags ?? {}).filter(([id]) => !q.dispositions?.[id]).map(([id, f]) => `${id} (${f.kind})`)
  return open.length ? `${open.length} slop signals need a decision: ${open.slice(0, 5).join(', ')}${open.length > 5 ? ', …' : ''}. Remove each and run quality.mjs again, or record why it stands: loop.mjs quality accept <id> "<reason>"` : null
}

// Every comment a human reviewer left must have become a finding, and the round
// ends when a human merged or closed the PR.
// The review ends when every comment from every reviewer, Copilot's and people's, has a
// settled finding, and the PR was approved, merged or closed. The same triage for all of them.
export function reviewRoundProblem(run) {
  if (!run.copilot?.state) return 'Copilot was not asked to review (github.mjs copilot-request, at the report)'
  if (run.copilot.state === 'requested') return `Copilot's review of ${run.copilot.head?.slice(0, 7)} is not in yet: github.mjs copilot-wait in the background, or wait for it (loop.mjs wait review reviewers "<what is open>")`
  const copilot = commentsProblem(run)
  if (copilot) return copilot
  const fetched = run.human_review?.comments
  if (!fetched) return 'the reviewers\' comments were not fetched yet (github.mjs human-comments)'
  const people = (run.findings ?? []).filter(f => f.source === 'human-review')
  const mapped = new Set(people.map(f => String(f.comment)))
  const missing = fetched.ids.filter(id => !mapped.has(String(id)))
  if (missing.length) return `${missing.length} of ${fetched.ids.length} reviewer comments have no finding (ids: ${missing.join(', ')}); record each with "source":"human-review","comment":"<id>"`
  const settled = findingsProblem((run.findings ?? []).filter(f => ['copilot', 'human-review'].includes(f.source)), run.findings ?? [])
  if (settled) return settled
  if (['MERGED', 'CLOSED'].includes(fetched.pr_state) || fetched.decision === 'APPROVED') return null
  return `PR ${run.pr} was ${String(fetched.pr_state ?? 'open').toLowerCase()}${fetched.decision ? ` (${fetched.decision.toLowerCase().replace(/_/g, ' ')})` : ', not approved'} when the comments were last fetched; ` +
    'the review ends on an approval, a merge or a close. Wait (loop.mjs wait review reviewers "<what is open>"), park the run when it will take a while (loop.mjs park "<why>"), and fetch again after'
}

// What a correction can become, from the most to the least reliable. `tooling` is a script, a seed
// task or a .devloops recipe entry in the product repo; `factory` means story-loop itself was wrong.
export const CHECK_KINDS = ['lint', 'type', 'test', 'api', 'tooling', 'review', 'feature-map', 'factory', 'prose', 'none']
// Every correction of this run (a finding that was fixed, a stage that sent work
// back) is named by a lesson, and each lesson says which check would catch its
// kind next time, or why none can.
export function lessonsProblem(run) {
  const lessons = run.lessons
  if (!Array.isArray(lessons)) return 'record what this run taught: loop.mjs put lessons \'[{"id":"l1","pattern":"<slug>","from":["r1","back:1"],"check":"lint","proposal":"…"}]\' (\'[]\' when nothing was corrected)'
  for (const l of lessons) {
    const name = `lesson ${l?.id ?? '(no id)'}`
    if (!l?.id) return `${name} needs an id`
    if (!/^[a-z0-9][a-z0-9-]*$/.test(String(l.pattern ?? ''))) return `${name} needs a pattern: a short lowercase slug naming the kind of mistake, reused when it happens again (missing-empty-state)`
    if (!Array.isArray(l.from) || !l.from.length) return `${name} needs "from": the finding ids and "back:<n>" rounds it was learned from`
    if (!CHECK_KINDS.includes(l.check)) return `${name} needs a check (${CHECK_KINDS.join(' | ')})`
    if (l.check === 'none' ? !l.note : !l.proposal) return l.check === 'none' ? `${name} says no check can catch this; say why (note)` : `${name} names a ${l.check} check; say what it would be (proposal)`
  }
  // Friction is learned from like a correction: each item the conductor recorded is named in a lesson.
  // So is a human reviewer's comment, whatever its verdict.
  if (!Array.isArray(run.friction)) return 'record what slowed this run down first: loop.mjs friction shows it, then loop.mjs put friction \'[{"id":"x1","what":"…"}]\' (\'[]\' when nothing did)'
  const named = new Set(lessons.flatMap(l => l.from.map(String)))
  const corrections = [...run.friction.map(x => String(x.id)), ...(run.findings ?? []).filter(f => f.verdict === 'fixed' || f.source === 'human-review').map(f => String(f.id)), ...(run.history ?? []).filter(h => h.to).map((_, i) => `back:${i + 1}`)] // a reopen is not a round back
  const missing = corrections.filter(c => !named.has(c))
  return missing.length ? `${missing.length} corrections have no lesson: ${missing.join(', ')}; each fixed finding, each human reviewer's comment, each round sent back and each friction item is named in a lesson's "from"` : null
}

// Levenshtein distance, for "did you mean" lists.
// The verbs a conductor reaches for; an unknown one is answered with the nearest.
const VERBS = ['start', 'pass', 'skip', 'block', 'wait', 'back', 'reopen', 'finding', 'review', 'angles', 'put', 'task', 'mutant', 'walkthrough', 'signoff',
  'verification', 'checks', 'note', 'inbox', 'handled', 'ledger', 'patterns', 'friction', 'followup', 'continue', 'park', 'story', 'config', 'steer', 'quality', 'recover', 'end', 'worktree', 'diagnostics']
const unknownVerb = verb => `unknown verb "${verb}"; did you mean "${[...VERBS].sort((a, b) => editDistance(verb, a) - editDistance(verb, b))[0]}"? (moves: start | pass | skip | block | wait | back | reopen)`
export function editDistance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    row = next
  }
  return row[b.length]
}
// One friction event for the run's feed: small on purpose, no output, no file contents.
export const frictionEvent = (what, stage, program, reason) => {
  const why = String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 160)
  return { kind: 'friction', what, stage: stage ?? null, program: program ?? null, reason: why,
    text: `${{ tool: 'failed', guard: 'refused by a guard', refused: 'refused' }[what]}: ${program ?? 'unknown'}${why ? ` (${why.slice(0, 80)})` : ''}` }
}
// The friction list the conductor records at the retro: what slowed the run, each named in a lesson.
export function frictionProblem(list) {
  if (!Array.isArray(list)) return 'friction is a JSON list: [{"id":"x1","what":"the brief named port 3000; the app ran on 3002"}], \'[]\' when nothing slowed the run'
  const ids = new Set()
  for (const [i, x] of list.entries()) {
    if (!x || typeof x.id !== 'string' || !x.id.trim()) return `friction item ${i + 1} needs an id (x1), named later in a lesson's "from"`
    if (ids.has(x.id)) return `friction id ${x.id} is used twice`
    ids.add(x.id)
    if (typeof x.what !== 'string' || !x.what.trim() || x.what.length > 240) return `friction ${x.id} needs "what": what was wrong, missing or slow, in one line (at most 240 characters)`
  }
  return null
}
// What slowed this run, for the retro: counts from the feed, the failures that repeated,
// and what the workers and the verifier reported. Read-only.
export function frictionReport(root, run) {
  let events = []
  try { events = readFileSync(paths(root).events, 'utf8').split('\n').flatMap(l => { try { return l ? [JSON.parse(l)] : [] } catch { return [] } }) } catch {}
  const c = frictionCounts(events)
  const list = o => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'
  const groups = {}
  for (const e of events.filter(e => e.kind === 'friction')) { const k = `${e.program ?? 'unknown'}: ${String(e.reason ?? '').slice(0, 80)}`; groups[k] = (groups[k] ?? 0) + 1 }
  const repeated = Object.entries(groups).filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1])
  const said = x => typeof x === 'string' && x.trim() && !/^none\.?$/i.test(x.trim())
  const workers = (run.tasks ?? []).filter(t => said(t.friction)).map(t => `  ${t.id}${t.tier ? ` (${t.tier})` : ''}: ${t.friction}`)
  const dir = runDir(root, run)
  const files = [resultsFile(root, run), ...(() => { try { return readdirSync(join(dir, 'attempts')).map(a => join(dir, 'attempts', a, 'results.json')) } catch { return [] } })()]
  const verifier = files.flatMap(f => { try { const d = JSON.parse(readFileSync(f, 'utf8')); return said(d?.friction) ? [`  verifier (${d.request ?? 'no request'}): ${d.friction}`] : [] } catch { return [] } })
  return [`friction in run ${run.story} (from the run's feed, diagnostics on or off):`,
    `  ${c.tool_failed} failed tool calls · ${c.guard_denied} guard denials · ${c.refused} refused loop.mjs commands`,
    `  by stage: ${list(c.by_stage)}`, `  failed, by program: ${list(c.by_program)}`,
    'repeated (the same failure twice or more):', ...(repeated.length ? repeated.map(([k, n]) => `  ${n}×  ${k}`) : ['  none']),
    'reported by workers and the verifier:', ...(workers.length || verifier.length ? [...workers, ...verifier] : ['  none']),
    Array.isArray(run.friction) ? `recorded: ${run.friction.length ? run.friction.map(x => x.id).join(', ') : '[] (nothing slowed the run)'}`
      : 'record what to learn from: loop.mjs put friction \'[{"id":"x1","what":"…"}]\' (\'[]\' when nothing slowed the run); name each item in a lesson\'s "from", like a correction',
  ].join('\n')
}

// The "later" a change leaves behind, each of which needs a cleanup entry at the report: the feature
// flag it ships behind, an accepted workaround comment, a finding rejected as a pre-existing defect
// ("introduced": false). Ids as an entry's "from" names them: flag:<name>, the signal id, the finding id.
export function cleanupSources(run) {
  const q = run.evidence?.quality
  return [
    ...(typeof run.lane?.flag === 'string' && run.lane.flag.trim() ? [`flag:${run.lane.flag}`] : []),
    ...Object.keys(q?.dispositions ?? {}).filter(id => q.flags?.[id]?.kind === 'workaround-comment'),
    ...(run.findings ?? []).filter(f => f.verdict === 'rejected' && f.introduced === false).map(f => String(f.id)),
  ]
}
// One entry per thing left for later: what, where it came from, when it can be done, and what leaving
// it costs; or why it needs no issue.
export function cleanupProblem(list) {
  const usage = 'cleanup is a JSON list: [{"id":"k1","what":"remove the reading_list_v2 flag","from":"flag:reading_list_v2","when":"two weeks at 100%","cost":"two code paths in the list view"}], an entry may say "no_issue":"<why>" instead of "cost"'
  if (!Array.isArray(list)) return usage
  const ids = new Set()
  for (const [i, c] of list.entries()) {
    const at = `cleanup ${c?.id ?? i + 1}`
    if (!c || typeof c.id !== 'string' || !c.id.trim()) return `cleanup entry ${i + 1} needs an id. ${usage}`
    if (ids.has(c.id)) return `cleanup id ${c.id} is used twice`
    ids.add(c.id)
    if (!short(c.what, 160)) return `${at} needs "what": what is to be removed, at most 160 characters`
    if (!short(c.from, 200)) return `${at} needs "from": the flag (flag:<name>), the signal id or the finding id it came from`
    if (!short(c.when, 160)) return `${at} needs "when": the condition under which it can be done, at most 160 characters`
    if (c.no_issue !== undefined ? !short(c.no_issue, 200) : !short(c.cost, 200)) return `${at} needs "cost" (what leaving it costs, for the issue) or "no_issue" (why no issue is needed), at most 200 characters`
  }
  return null
}

// Why `stage` may not pass yet, or null. The CLI asks this before every pass.
// The story's title and text, from Shortcut (short CLI) or GitHub (gh), as they are now.
// STORY_LOOP_GH and STORY_LOOP_SHORT name other binaries (tests use fakes).
export function fetchStory(run) {
  const opts = { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }
  const id = String(run.story)
  // A task has no ticket: the words the run was started with are its text, and they do not change.
  if (id.startsWith('task-')) { const [title, ...body] = String(run.source ?? '').trim().split('\n'); return { title, body: body.join('\n') } }
  if (id.startsWith('gh-')) {
    const j = JSON.parse(execFileSync(process.env.STORY_LOOP_GH || 'gh', ['issue', 'view', id.slice(3), ...(run.repo ? ['--repo', run.repo] : []), '--json', 'title,body'], opts))
    return { title: String(j.title ?? ''), body: String(j.body ?? '') }
  }
  const out = execFileSync(process.env.STORY_LOOP_SHORT || 'short', ['story', id.replace(/^sc-/, ''), '-q', '-f', '%j'], opts)
  const j = JSON.parse(out.slice(out.indexOf('{')))
  return { title: String(j.name ?? ''), body: String(j.description ?? '') }
}
export const storyDigest = s => createHash('sha256').update(`${s.title.trim()}\n\n${s.body.replace(/\r\n/g, '\n').trim()}`).digest('hex')
// What the push needs: the story read again in this push attempt, and not changed since the sign-off.
export function storyProblem(run) {
  if (!run.story_text?.digest) return null
  const attempt = run.stages.push?.attempt ?? 1
  const check = (run.story_checks ?? []).filter(c => c.stage === 'push' && c.attempt === attempt).at(-1)
  if (!check) return 'read the story again before publishing (loop.mjs story): a story edited since the sign-off changes what this code should do'
  return check.result === 'changed' ? 'the story changed since the sign-off and the human has not said the plan still holds (loop.mjs story --accept "human: …")' : null
}

export function passProblem(root, run, stage) {
  const tree = headTree(root)
  const head = headCommit(root)
  const subject = subjectOf(root, run, tree)
  // Every finished gate, decided now: a failed rerun, a running replacement, a moved base or a lost artifact all count.
  const stale = () => {
    const open = Object.entries(gateProblems(root, run, subject))
    return open.length ? `${open.map(([id]) => id).join(', ')} no longer hold for this code (${open.map(([id, why]) => `${id}: ${why}`).join('; ')}); run what failed again, or go back to build so they run on this code` : null
  }
  switch (stage) {
    case 'contract': {
      const missing = ['title', 'branch', 'pr', 'base'].filter(k => !run[k])
      if (missing.length) return `record ${missing.join(', ')} first (loop.mjs put …)`
      if (!Array.isArray(run.checks)) return 'record the approved check list (loop.mjs checks set …)'
      if (laneProblem(run.lane)) return `record the lane the human signed off (loop.mjs put lane …): ${laneProblem(run.lane)}`
      if (!run.story_text) return 'read the story the plan is signed on first (loop.mjs story), or record why it cannot be read (loop.mjs story --unavailable "<the error>")'
      if (!run.signoff?.revision) return 'no sign-off on record: write signoff.json, run loop.mjs signoff <file>, then loop.mjs wait contract human'
      if (run.signoff.asked !== run.signoff.revision) return `sign-off version ${run.signoff.revision} was never put to the human: loop.mjs wait contract human "sign-off, version ${run.signoff.revision}"`
      // Asked is not approved: the pass needs the human's yes to this version, from the board or recorded from the chat.
      const approval = signoffApproval(root, run)
      if (!approval) return `sign-off version ${run.signoff.revision} has no approval on record: the human approves it on the board; when they approved in the chat instead, record their words with loop.mjs signoff --approved "human: <their words>"`
      if (approval.verdict !== 'yes') return `the human asked for changes to sign-off version ${run.signoff.revision} on the board: rework the plan, record it again (loop.mjs signoff <file>) and put the new version to them`
      const signed = readSignoff(root, run)
      if (!signed) return 'the recorded sign-off page cannot be read; record it again with loop.mjs signoff <file>'
      const differs = [['branch', signed.branch, run.branch], ['base', signed.base, run.base], ['lane', signed.lane?.lane, run.lane?.lane]].filter(([, a, b]) => a !== b)
      if (differs.length) return `the run differs from what was signed: ${differs.map(([k, a, b]) => `${k} "${b}", signed "${a}"`).join(', ')}; record what was signed, or sign again`
      let branch = ''
      try { branch = gitIn(root)('rev-parse', '--abbrev-ref', 'HEAD') } catch {}
      return branch === run.branch ? null : `the checkout is on "${branch}", not the story branch "${run.branch}"`
    }
    case 'build': {
      if (!run.tasks?.length) return 'no tasks recorded'
      const open = run.tasks.filter(t => t.status !== 'accepted')
      if (open.length) return `tasks not accepted yet: ${open.map(t => t.title ?? t.id).join(', ')}`
      if (dirty(root)) return 'the checkout has uncommitted changes; commit the integrated work first'
      return evidenceProblem(root, run, 'build', subject)
    }
    case 'quality': {
      return evidenceProblem(root, run, 'quality', subject) ?? (dirty(root) ? 'commit first; the gate covers committed code' : null)
    }
    case 'test_review': {
      const own = evidenceProblem(root, run, 'test_review', subject)
      if (own) return own
      // Tests added for surviving mutants are code the quality gate has not seen: check them now, not at the push.
      if (run.stages.quality?.status === 'passed') {
        const qWhy = gateProblem(root, run, 'quality', subject)
        if (qWhy) return `test review changed the code after the quality gate; run quality.mjs again on it (a clean run brings the gate up to date). The gate says: ${qWhy}`
      }
      for (const id of groupOf('test_review')) {
        if (id === 'test_review') continue
        const sWhy = evidenceStale(root, run, id, tree)
        if (sWhy) return `${id} passed on code test review changed since (${sWhy}); run it again on this code: loop.mjs reopen ${id} "<why>"`
      }
      return dirty(root) ? 'commit the test changes first' : null
    }
    case 'verify': {
      const request = run.stages.verify.request
      if (request && request.tree !== tree && !testsOnlySince(root, request.commit)) return 'the code changed since verify started; run loop.mjs start verify again so the browser tests this code'
      if (dirtyCode(root)) return 'the checkout has uncommitted changes outside tests; the browser must have tested committed code'
      const envNow = run.environment ? verifyRequest(run, tree, head) : null
      const moved = request && envNow && request.checks_revision === (run.checks_revision ?? 0) &&
        (request.env_tag !== undefined ? request.env_tag !== envNow.env_tag : envNow.id !== request.id)
      if (moved) return 'the environment changed since verify started; run loop.mjs start verify again so the results name where they ran'
      return verifyProblem(root, run) ??
        (run.browser ? null : 'record the browser that was used (loop.mjs put browser chrome|browseros|playwright)')
    }
    case 'second_review': {
      return evidenceProblem(root, run, 'second_review', subject) ?? (dirtyCode(root) ? 'commit first' : null)
    }
    case 'push': {
      const s = stale(); if (s) return s
      const sp = storyProblem(run); if (sp) return sp
      if (run.pushed?.state !== 'confirmed' || run.pushed?.stage === 'contract') return 'nothing published yet (publish.mjs)'
      return run.pushed.sha === head ? null : `the published commit ${run.pushed.sha.slice(0, 7)} is not HEAD ${head?.slice(0, 7)}; publish again`
    }
    case 'report': {
      // The last gate looks again at everything, not at the labels earlier stages left.
      const s = stale(); if (s) return s
      const fp = findingsProblem(run.findings ?? []); if (fp) return fp
      // The PR is ready and both kinds of reviewer were asked before the report: they read it while CI runs.
      if (run.ready?.sha !== head) return 'the PR is not marked ready for HEAD (github.mjs ready)'
      if (!run.copilot?.state) return 'Copilot was not asked to review (github.mjs copilot-request)'
      { const owed = cleanupSources(run).filter(src => !(run.cleanup ?? []).some(c => c.from === src))
        if (owed.length) return `${owed.length} thing${owed.length === 1 ? '' : 's'} left for later ha${owed.length === 1 ? 's' : 've'} no cleanup entry: ${owed.join(', ')}; record each with loop.mjs put cleanup '[{"id":"k1","what":"…","from":"${owed[0]}","when":"…","cost":"…"}]' (or "no_issue":"<why>" instead of "cost")` }
      if (run.pushed?.sha !== head) return 'HEAD is not the published commit'
      if (run.ci?.sha !== head) return 'no required-CI result for HEAD (github.mjs ci)'
      if (!['pass', 'none'].includes(run.ci.state)) return `required CI is ${run.ci.state} on HEAD`
      if (run.ci.state === 'none' && run.ci.required?.length !== 0) return 'no checks reported on HEAD yet and the required checks are unknown; run github.mjs ci again'
      if (run.report?.sha === head && run.report.state !== 'confirmed') return `the report was ${run.report.state}, not confirmed on the PR; run github.mjs report again to reconcile`
      if (!(run.report?.sha === head && run.report.comment_id)) return 'the report for HEAD is not posted (github.mjs report)'
      if (run.walkthrough?.tree !== tree) return 'no walkthrough for HEAD: write it and record it with loop.mjs walkthrough <file>'
      return subject.merge_base && run.walkthrough.merge_base === subject.merge_base ? null : 'the walkthrough explains the diff from another base than the run\'s now; write it again (loop.mjs walkthrough <file>)'
    }
    case 'review': {
      const s = stale(); if (s) return s
      return reviewRoundProblem(run) ?? (run.pushed?.sha === head ? null : 'HEAD is not the published commit; a code fix goes back to build (loop.mjs back review build "<what>")')
    }
    case 'retro':
      return lessonsProblem(run)
  }
  return null
}

// What a passing stage stamps on itself so later changes can be detected.
export function passStamp(root, stage, run) {
  if (!FRESH.includes(stage)) return {}
  const provenance = stage === 'verify' ? { provenance: run?.stages.verify.request?.environment?.provenance ?? null } : {}
  const lane = stage === 'test_review' ? { lane: run?.evidence?.mutants?.lane ?? run?.lane?.lane ?? null } : {}
  return { tree: headTree(root), commit: headCommit(root), ...provenance, ...lane }
}

// ---- CLI ---------------------------------------------------------------------

// moved: { verb, stage } for the answer to a successful move: the row of the stage it changed instead of the
// whole table, and no pointer to the stage file a start names on its own line. Everything else stays: the
// outstanding helpers, stale gates, steering, the board, what is next and where its instructions are.
export function status(run, root = null, moved = null) {
  const cur = current(run)
  // The same decision publication and the board use, for every gate whose stage is done.
  let gates = {}
  if (root) { try { gates = gateProblems(root, run) } catch { /* not a checkout any more */ } }
  const now = active(run)
  const rows = GRAPH.stages.map(({ id, label }) => {
    const s = run.stages[id]
    const extra = [s.rounds ? `round ${s.rounds + 1}` : '', s.waiting_on ? `waiting on ${s.waiting_on}` : '', s.reason ?? '',
      s.status === 'running' && s.request ? `request ${s.request.id}` : '',
      id === 'verify' && (s.provenance ?? s.request?.environment?.provenance) === 'unlinked' ? 'environment NOT linked to this code' : '']
      .filter(Boolean).join(' · ')
    return `${now.includes(id) ? '>' : ' '} ${label.padEnd(15)} ${s.status.padEnd(8)} ${extra}`
  })
  const owner = run.owner?.session ? `owner ${run.owner.session}` : 'no owner yet'
  // Helpers still at work for this run: a new owner should know before starting the same thing again.
  const ops = Object.entries(run.ops ?? {}).map(([op, o]) => `outstanding: ${o.kind} ${op} for ${o.stage} attempt ${o.attempt}, started ${o.started_at} (${alive(o.pid) ? `pid ${o.pid}, still running` : 'its process is gone'})`)
  const held = [...Object.entries(gates).map(([id, why]) => `NOT CURRENT: ${id}: ${why}`),
    ...steering(run).map(d => `STEERING: ${d.id} ${steerLabel(d)} · ${d.state.replace('_', ' ')} (from the ${d.by})`)]
  const board = root ? boardUrl(root) : null
  const head = `story-loop ${run.story}${run.branch ? ` · ${run.branch}` : ''}${run.pr ? ` · PR ${run.pr}` : ''} · ${owner}${run.diagnostics?.enabled ? ' · diagnostics on' : ''}`
  const at = moved && GRAPH.stages.findIndex(s => s.id === moved.stage)
  const table = moved ? [`story-loop ${run.story} · ${rows[at].slice(2).replace(/\s+/g, ' ').trim()}`] : [head, ...rows]
  const pointers = now.filter(id => !(moved?.verb === 'start' && id === moved.stage)).map(id => `  read before working on ${id}: ${stageFile(id)}`)
  return [...table, ...ops, ...held,
    ...(board ? [`board: ${board}`] : []),
    ...(cur ? [`next: ${now.join(' + ')}${now.length > 1 ? ' (side by side)' : ''}`, ...pointers] : ['all stages done'])].join('\n')
}

export function repoRoot() {
  try { return execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return process.cwd() }
}

// Recording on or off for the active run; the run state carries the switch so hooks and helpers find it.
function setDiagnostics(root, enabled) {
  return update(root, r => {
    if (Boolean(r.diagnostics?.enabled) === enabled) return undefined
    return { ...r, diagnostics: toggle(root, r, enabled) }
  })
}

// ---- parallel runs ----------------------------------------------------------------
// One checkout holds one run. A second story runs in its own worktree beside the
// checkout (<repo>-story-loop/<story>), with the untracked files the repo's .devloops
// lists (worktree.entries: copy or link) and its own ports, recorded in
// .start-story/ports.json for the board and the browser check.

// worktree.entries from the repo's .devloops; node_modules linked when there is none.
export function worktreeEntries(root) {
  const entries = readDevloops(root).worktree
  return entries?.length ? entries : [{ path: 'node_modules', mode: 'link' }]
}

// Ports for the n-th parallel run: the board and the app each get their own.
export const portsFor = n => ({ board: 4317 + n, app: 3000 + n })

// Why Rails specs of two runs would collide: one test database for every checkout.
export function sharedTestDatabase(root) {
  let yml
  try { yml = readFileSync(join(root, 'config', 'database.yml'), 'utf8') } catch { return null }
  const test = yml.match(/^test:[^\n]*\n((?:[ \t]+[^\n]*\n?)*)/m)?.[1] ?? ''
  return /TEST_ENV_NUMBER/.test(test) ? null
    : 'config/database.yml names one test database for every checkout: two runs must not run Rails specs or Rails mutants at the same time (name it after TEST_ENV_NUMBER to separate them)'
}

export function parallelWorktree(root, input, { fetch = true } = {}) {
  const story = startId(input) ?? fail('usage: loop.mjs worktree SC-12345 | gh-123 | <story or issue URL> | "<the task in your own words>"')
  const git = gitIn(root)
  const home = join(dirname(root), `${basename(root)}-story-loop`)
  const dir = join(home, story)
  if (existsSync(dir)) {
    existsSync(join(dir, '.git')) || fail(`${dir} exists and is not a worktree; move it away first`)
    let ports = null
    try { ports = JSON.parse(readFileSync(join(dir, '.start-story', 'ports.json'), 'utf8')) } catch {}
    return { story, dir, existing: true, ports, linked: [], missing: [], warning: sharedTestDatabase(root) }
  }
  if (fetch) try { git('fetch', '--quiet', 'origin') } catch { /* offline: the last fetched base will do */ }
  let base = 'HEAD'
  try { base = git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD').trim() } catch { try { git('rev-parse', '--verify', '--quiet', 'origin/main'); base = 'origin/main' } catch {} }
  mkdirSync(home, { recursive: true })
  // Ports are leased to the worktree, not counted from the folder: a removed worktree frees
  // its own number and never makes a new story take a live neighbour's.
  const n = acquire(root, 'ports', { path: dir })
  git('worktree', 'add', '--detach', '--quiet', dir, base)
  const linked = [], missing = []
  for (const { path, mode } of worktreeEntries(root)) {
    const from = join(root, path), to = join(dir, path)
    if (!existsSync(from)) { missing.push(path); continue }
    if (existsSync(to)) continue
    mkdirSync(dirname(to), { recursive: true })
    mode === 'copy' ? cpSync(from, to, { recursive: true }) : symlinkSync(from, to)
    linked.push(`${path} (${mode})`)
  }
  const ports = portsFor(n)
  mkdirSync(join(dir, '.start-story'), { recursive: true })
  writeFileSync(join(dir, '.start-story', 'ports.json'), JSON.stringify(ports, null, 2) + '\n')
  return { story, dir, base, existing: false, ports, linked, missing, warning: sharedTestDatabase(root) }
}

function init(input, diagnostics = false) {
  const story = startId(input) ?? fail('usage: loop.mjs init SC-12345 | gh-123 | <story or issue URL> | "<the task in your own words>" [--diagnostics]')
  const root = repoRoot()
  let origin = null
  try { origin = remoteRepo(gitIn(root)('remote', 'get-url', 'origin')) } catch {}
  const repo = issueRepo(input)
  repo && origin && repo !== origin && fail(`that issue belongs to ${repo}, but this checkout's origin is ${origin}; run from a checkout of ${repo}`)
  const p = paths(root)
  mkdirSync(p.dir, { recursive: true })
  // Check, archive and create are one step under the lock: two inits never replace each other's run.
  console.log(status(withLock(root, () => {
    if (existsSync(p.active)) {
      const old = load(root)
      old.story === story || current(old) === null || fail(`another run is active here (${old.story}); run this story beside it with: loop.mjs worktree ${story.startsWith('task-') ? JSON.stringify(String(input).trim()) : story}, or finish that one first (loop.mjs end)`)
      if (old.story === story) {
        if (!diagnostics || old.diagnostics?.enabled) return old
        const next = { ...old, diagnostics: toggle(root, old, true), revision: (old.revision ?? 0) + 1 }
        save(root, next)
        return next
      }
      if (existsSync(legacyInbox(root))) writeInbox(root, old, readInbox(root, old))
      archive(root, old)
    }
    // A task's text is its words: its id alone cannot start it.
    story.startsWith('task-') && !taskId(input) && fail(`no run for ${story} here; a task starts from its words: loop.mjs init "<the task in your own words>"`)
    // A shared inbox from before 0.7 belongs to an old story, never to this one.
    if (existsSync(legacyInbox(root))) renameSync(legacyInbox(root), `${legacyInbox(root)}.old-${Date.now()}`)
    writeFileSync(p.events, '')
    const run = { ...newRun(story), source: String(input), repo: repo ?? origin }
    if (diagnostics) run.diagnostics = toggle(root, run, true)
    save(root, run)
    emit(root, { kind: 'stage', text: `run started for ${story}` })
    record(root, 'run.start', { source: String(input), repo: run.repo, schema: SCHEMA, lease_minutes: LEASE_MS / 60_000, max_rounds: GRAPH.maxRounds, models: GRAPH.models })
    return run
  })))
}

// The review waits on people for hours or days, so a run waiting on its reviewers parks:
// it is archived like an ended run and the checkout is free for the next story. Every run of
// the repository (any worktree) parked at its review, newest per story.
export function parkedRuns(root) {
  let roots = [root]
  try { roots = [...new Set([root, ...gitIn(root)('worktree', 'list', '--porcelain').split('\n').filter(l => l.startsWith('worktree ')).map(l => l.slice(9))])] } catch {}
  const newest = new Map()
  for (const r of roots) {
    let stories = []
    try { stories = readdirSync(join(r, '.start-story'), { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name) } catch { continue }
    for (const story of stories) {
      let files = []
      try { files = readdirSync(join(r, '.start-story', story)).filter(n => /^run-\d+\.json$/.test(n)) } catch { continue }
      for (const n of files) {
        const at = Number(n.slice(4, -5))
        if ((newest.get(story)?.at ?? -1) < at) newest.set(story, { story, at, file: join(r, '.start-story', story, n) })
      }
    }
  }
  return [...newest.values()].flatMap(e => {
    try { const run = readValid(e.file, data => runProblem(migrate(data))); const m = migrate(run); return current(m) === 'review' ? [{ ...e, run: m }] : [] } catch { return [] }
  }).sort((a, b) => b.at - a.at)
}

// `/story-loop continue [story]`: the run active here, or a parked one brought back.
// (`followup` and `/story-loop review <story>` are the old names of the same thing.)
function resume(input) {
  const named = input.trim() ? storyId(input) ?? fail('usage: loop.mjs continue [SC-12345 | gh-123 | <story or issue URL>]') : null
  const root = repoRoot()
  const p = paths(root)
  console.log(status(withLock(root, () => {
    if (existsSync(p.active)) {
      const old = load(root)
      // Run twice, or resumed in a later session: the run is already here.
      if (!named || old.story === named) {
        if (current(old) !== null) return old
        if (!named) fail(`the run of ${old.story} here is finished; start the next story with loop.mjs init <story>`)
      }
      current(old) === null || fail(`another run is active here (${old.story}); finish or park that one first, or continue ${named} beside it in its own worktree: loop.mjs worktree ${named}`)
      archive(root, old)
    }
    const parked = parkedRuns(root)
    const pick = named ? parked.find(e => e.story === named) : parked.length === 1 ? parked[0] : null
    if (!pick) {
      if (named) fail(`no parked run of ${named} in this repository (parked: ${parked.map(e => e.story).join(', ') || 'none'}); a new change is a new run: loop.mjs init ${named.startsWith('task-') ? '"<the task in your own words>"' : named}`)
      fail(parked.length ? `${parked.length} runs are parked here; name one: ${parked.map(e => `loop.mjs continue ${e.story} (PR ${e.run.pr ?? '?'}, parked ${e.run.parked?.at?.slice(0, 16) ?? 'before 0.30'})`).join(' | ')}`
        : 'nothing to continue here: no active run and none parked (loop.mjs init SC-12345 starts one)')
    }
    // A new session conducts it: no owner until the hook gives it to the session that drives it, and no helpers of the old one.
    const { parked: was, ...kept } = pick.run
    const run = { ...kept, owner: null, ops: {}, live_workers: {}, stop_blocks: 0, revision: (kept.revision ?? 0) + 1, followups: (kept.followups ?? 0) + 1, parks: [...(kept.parks ?? []), ...(was ? [{ ...was, until: new Date().toISOString() }] : [])] }
    const feed = pick.file.replace(/run-(\d+)\.json$/, 'events-$1.jsonl')
    existsSync(feed) ? copyFileSync(feed, p.events) : writeFileSync(p.events, '')
    save(root, run)
    rmSync(pick.file)
    rmSync(feed, { force: true })
    emit(root, { kind: 'stage', text: `${pick.story} continues at its review` })
    record(root, 'run.followup', { from: pick.file, followups: run.followups })
    return run
  })))
}

// An ended run is kept next to its evidence, never deleted. Helpers still working
// for it are asked to stop; a result that arrives anyway is refused as stale.
function archive(root, run, { ledger = true } = {}) {
  const cancelled = cancelOps(run)
  // Every run leaves its line in the ledger, also one that was dropped half way. A ledger that cannot be written never keeps a run from ending.
  if (ledger) try { appendLedger(root, run, { ended: true }) } catch { /* the run's own record is still kept below */ }
  record(root, 'run.end', { cancelled, stage: current(run) })
  mkdirSync(runDir(root, run), { recursive: true })
  const at = Date.now()
  // The feed goes with it: a follow-up restores both, so its ledger line still sees the first session's stage moves.
  try { copyFileSync(paths(root).events, join(runDir(root, run), `events-${at}.jsonl`)) } catch { /* no feed to keep */ }
  renameSync(paths(root).active, join(runDir(root, run), `run-${at}.json`))
}

// Moves browser results aside so they never count again.
function archiveAttempt(root, run, name) {
  let dir = join(runDir(root, run), 'attempts', String(name))
  if (existsSync(dir)) dir += `-${Date.now()}`
  for (const from of [resultsFile(root, run), evidenceDir(root, run)]) {
    if (!existsSync(from)) continue
    mkdirSync(dir, { recursive: true })
    renameSync(from, join(dir, from.split(sep).pop()))
  }
  return dir
}

// The passes the browser gave this attempt, kept for the next one to carry over
// where no changed code serves their step. Null when nothing passed here.
function verifyPrior(root, run) {
  const request = run.stages.verify.request
  const report = request ? verifyReport(root, run) : null
  const ok = new Set((report?.rows ?? []).filter(r => r.accepted).map(r => r.id))
  if (!ok.size || !request.commit) return null
  const results = readResults(root, run).filter(r => ok.has(r.id))
  return { request: request.id, commit: request.commit, checks_revision: request.checks_revision, environment: request.environment?.url, results }
}

// Puts the carried-over passes into this attempt's results, screenshots copied in;
// a pass whose screenshot is gone is run again instead.
function carryOver(root, run, request, prior, ids) {
  const kept = []
  const dest = evidenceDir(root, run)
  for (const r of prior.results.filter(x => ids.includes(x.id))) {
    const files = (r.evidence ?? []).map(f => [join(prior.dir, 'evidence', String(f)), join(dest, String(f))])
    if (!files.length || !files.every(([from]) => existsSync(from))) continue
    mkdirSync(dest, { recursive: true })
    for (const [from, to] of files) { mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to) }
    kept.push({ ...r, carried: { from: prior.request, commit: prior.commit } })
  }
  mkdirSync(dirname(resultsFile(root, run)), { recursive: true })
  writeFileSync(resultsFile(root, run), JSON.stringify({ request: request.id, results: kept }, null, 2))
  return kept.map(r => r.id)
}

// Puts the last good copy back in place of a file that is not what `problem`
// accepts (cut off, or valid JSON of the wrong shape); the broken one is kept.
// A backup is restored only when it is itself valid.
function restore(file, prev, problem, what) {
  try { readValid(file, problem); return null } catch (error) { if (error.code === 'ENOENT') return null }
  try { readValid(prev, problem) } catch (error) {
    fail(`${what}: ${file} is unreadable and there is no valid backup at ${prev} (${error.code === 'ENOENT' ? 'none was kept' : error.message}). Nothing was changed; the broken file is still there`)
  }
  const kept = `${file}.broken-${Date.now()}`
  renameSync(file, kept)
  copyFileSync(prev, file)
  return kept
}
function recover(root) {
  const p = paths(root)
  withLock(root, () => {
    const state = restore(p.active, p.prev, data => runProblem(migrate(data)), 'the run state')
    const inbox = inboxFile(root, load(root))
    const notes = restore(inbox, `${inbox}.prev`, notesProblem, 'the notes')
    if (!state && !notes) return console.log('the run state and the notes are readable; nothing to recover')
    record(root, 'recover', { state: Boolean(state), notes: Boolean(notes) })
    emit(root, { kind: 'note', text: `${[state && 'run state', notes && 'notes'].filter(Boolean).join(' and ')} restored from the last good copy` })
    for (const kept of [state, notes].filter(Boolean)) console.log(`restored the last good copy; the broken file is kept at ${kept}`)
    if (notes) console.log('a note typed after that copy was made is only in the broken file; read it there')
  })
}

// `diagnostics export` works for any run that recorded, the active one or one that ended long ago.
function exportDiagnostics(args) {
  const opt = name => { const i = args.indexOf(`--${name}`); return i < 0 ? undefined : args[i + 1] }
  const root = findRoot() ?? repoRoot()
  let id = opt('run')
  if (!id) { try { id = runKey(load(root)) } catch { fail('no active run here; name the run: loop.mjs diagnostics export --run <run id> (the ids are the folder names under .start-story/<story>/diagnostics/)') } }
  const out = exportBundle(root, id, { screenshots: args.includes('--screenshots'), out: opt('out') && resolve(opt('out')) })
  console.log(`diagnostics of run ${id} exported to ${out.dest}`)
  console.log(`${out.events} events, ${out.artifacts} files copied, ${out.omitted} listed but not copied${out.complete ? '' : '; the recording is INCOMPLETE, see "Recording limitations" in summary.md'}`)
  console.log('Nothing was uploaded. Read summary.md first; it ends with the prompt for the agent that analyses the bundle.')
}

function diagnostics(root, run, [sub, ...rest]) {
  if (sub === 'on' || sub === 'off') {
    const next = setDiagnostics(root, sub === 'on')
    if (sub === 'on') record(root, 'diagnostics.on', { stage: current(next) })
    return console.log(`diagnostics ${sub} for run ${runKey(next)}${sub === 'on' ? `; events go to ${diagDir(root, next.story, runKey(next))}` : '; what was recorded so far is kept'}`)
  }
  // What no script can see (a capability the human confirmed, a setup result): the conductor's own note in the stream.
  if (sub === 'mark') {
    rest.length >= 2 || fail('usage: loop.mjs diagnostics mark <kind> "<what>"')
    return console.log(record(root, `mark.${rest[0]}`, { text: rest.slice(1).join(' '), stage: current(run) }) ? 'recorded' : 'diagnostics are off; nothing recorded')
  }
  if (sub && sub !== 'status') fail('usage: loop.mjs diagnostics status | on | off | mark <kind> "<what>" | export [--run <id>] [--screenshots] [--out <dir>]')
  const dir = diagDir(root, run.story, runKey(run))
  const manifest = readManifest(dir)
  if (!manifest) return console.log(`diagnostics are off for run ${runKey(run)} and nothing was recorded (loop.mjs diagnostics on)`)
  const { events, unreadable } = readEvents(dir)
  console.log(`diagnostics ${run.diagnostics?.enabled ? 'on' : 'off'} for run ${runKey(run)} · ${events.length} events${unreadable ? ` · ${unreadable} unreadable line(s)` : ''}`)
  console.log(`coverage: ${manifest.coverage}`)
  console.log(`stream: ${dir}`)
}

function main(argv) {
  const [verb, ...args] = argv
  if (verb === 'init' || verb === 'followup' || verb === 'continue') {
    verb === 'init' ? init(args.filter(a => a !== '--diagnostics').join(' '), args.includes('--diagnostics')) : resume(args.join(' '))
    return tellBoard(findRoot(), false)
  }
  if (verb === 'diagnostics' && args[0] === 'export') return exportDiagnostics(args.slice(1))
  // A second story beside the active run: its own worktree, files and ports.
  if (verb === 'worktree') {
    const w = parallelWorktree(findRoot() ?? repoRoot(), args.join(' '))
    console.log([
      `${w.existing ? 'Worktree already there' : 'Worktree ready'} for ${w.story}: ${w.dir}${w.base ? ` (from ${w.base})` : ''}`,
      w.linked.length ? `set up: ${w.linked.join(', ')}` : null,
      w.missing.length ? `not found in this checkout, so not set up: ${w.missing.join(', ')}` : null,
      w.ports ? `ports: board ${w.ports.board}, app ${w.ports.app} (in .start-story/ports.json)` : null,
      w.warning ? `careful: ${w.warning}` : null,
      // A task starts from its words, never from its id.
      `Next: open a new Claude Code session in that folder, on Opus, and run /story-loop ${w.story.startsWith('task-') ? (taskId(args.join(' ')) ? args.join(' ').trim() : '<the task in the same words>') : w.story} there.`,
    ].filter(Boolean).join('\n'))
    return
  }
  // The ledger outlives every run, so it is read with or without an active one.
  if (verb === 'ledger') {
    const at = findRoot() ?? repoRoot()
    if (args[0] === '--lessons') return console.log(ledgerLessons(readLedger(at), readHandled(at)))
    if (args[0] === '--decisions') return console.log(ledgerDecisions(readLedger(at)))
    return console.log(`${ledgerSummary(readLedger(at), readHandled(at))}\n\n(${ledgerFile(at)})`)
  }
  // What the repo's .devloops gives the run, with every problem in it; no run needed.
  if (verb === 'config') {
    const c = readDevloops(findRoot() ?? repoRoot())
    console.log(args.includes('--json') ? JSON.stringify(c) : configReport(c))
    if (c.problems.some(p => p.level === 'error')) process.exitCode = 1
    return
  }
  // A check built for a lesson landed: the pattern is marked handled, so a later run that hits it again shows the check did not hold.
  if (verb === 'handled') {
    const at = findRoot() ?? repoRoot()
    const [pattern, by] = args
    pattern ?? fail('usage: loop.mjs handled <pattern> <where the check landed: PR, commit or issue>')
    readLedger(at).some(e => (e.lessons ?? []).some(l => l.pattern === pattern)) || fail(`no lesson in the ledger has the pattern ${pattern} (loop.mjs ledger --lessons lists them)`)
    by || fail('say where the check landed: loop.mjs handled <pattern> "<PR, commit or issue>"')
    const h = markHandled(at, pattern, by)
    return console.log(`${pattern} handled: check landed ${h.at.slice(0, 10)} (${h.by})`)
  }
  // The catalog as an index: one line per pattern. The board holds the rest (what it is, when it does not fit).
  // Cut down to what can apply: the repository's stack, and the areas named or read from the story's diff.
  if (verb === 'patterns') {
    let at = null
    try { at = findRoot() ?? repoRoot() } catch {}
    const list = catalog(at)
    if (args.includes('--all')) return console.log(patternIndex(list))
    const i = args.indexOf('--areas')
    let areas = i < 0 ? null : String(args[i + 1] ?? '').split(',').filter(Boolean)
    areas?.every(a => AREAS.includes(a)) === false && fail(`--areas takes a comma-separated list of: ${AREAS.join(', ')}`)
    if (!areas && at) { try { const files = Object.keys(changedRanges(at, findRoot() ? load(at).base : undefined)); if (files.length) areas = areasOf(files) } catch {} }
    return console.log(patternIndex(list, { stack: at ? detectStack(at) : STACKS, areas: areas ?? AREAS }))
  }
  const root = findRoot()
  if (!root) {
    const facts = endedRun(repoRoot())
    fail(facts ? `no active story-loop run here. ${facts} To start another story: loop.mjs init SC-12345` : 'no active story-loop run here (loop.mjs init SC-12345)')
  }
  if (verb === 'recover') return recover(root)
  const run = load(root)
  if (!verb || verb === 'status') return console.log(status(run, root))
  // One field (json lane, json stages.verify.request) keeps the whole run out of the conversation.
  if (verb === 'json') return console.log(JSON.stringify(args[0] ? args[0].split('.').reduce((v, k) => v?.[k], run) ?? null : run))
  if (verb === 'report-draft') {
    const at = args.indexOf('--out')
    const file = resolve(root, at >= 0 ? args[at + 1] ?? fail('usage: loop.mjs report-draft [--out <file>] [--force]') : join(runDir(root, run), 'report.md'))
    // A report already filled in is the conductor's writing: it is not replaced by accident.
    if (existsSync(file) && !readFileSync(file, 'utf8').includes(SLOT) && !args.includes('--force')) fail(`${file} is a finished report (no open slot); --force writes the draft over it`)
    let flow = null
    try { flow = readFileSync(join(runDir(root, run), 'flow.md'), 'utf8') } catch {}
    const draft = reportDraft({ run, results: readResultsFile(root, run), flow, rated: reviewerRatings(run) })
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, draft)
    return console.log(`report draft: ${file}  (${draft.split(SLOT).length - 1} slots to fill, each marked "${SLOT}"; the facts are from the run's state: do not retype them)`)
  }
  if (verb === 'diff') {
    const since = args[0] === '--since' ? args[1] ?? fail('usage: loop.mjs diff [--since <commit>]') : null
    const d = writeDiff(root, run, { since })
    return console.log(`diff: ${d.file}  (${d.from.slice(0, 12)}..${d.head.slice(0, 12)}, ${d.stat})\nGive agents this path to read; do not print the diff into the conversation.`)
  }
  if (verb === 'friction') return console.log(frictionReport(root, run))
  if (verb === 'diagnostics') return diagnostics(root, run, args)
  // The hook does the actual acquire, because only it knows the session id.
  if (verb === 'acquire') return console.log(status(run, root))
  if (verb === 'batch') return batch(root, args)
  const started = Date.now()
  // Every command that can change the run leaves one record: what was asked and whether it was accepted or refused, and why.
  try {
    const result = command(root, run, verb, args)
    if (!MOVES.has(verb)) record(root, 'cli', { verb, outcome: 'accepted', args, elapsed_ms: Date.now() - started })
    if (verb === 'wait' && args[1] === 'human' && existsSync(paths(root).active)) tellBoard(root, true)
    return result
  } catch (error) {
    record(root, MOVES.has(verb) ? 'transition' : 'cli', { verb, stage: MOVES.has(verb) ? args[0] : undefined, outcome: 'rejected', reason: error.message, args, elapsed_ms: Date.now() - started })
    // A refusal is friction the retro reads (loop.mjs friction), diagnostics on or off. Never in the way of the refusal itself.
    try { emit(root, frictionEvent('refused', MOVES.has(verb) && args[0] ? args[0] : current(run), `loop.mjs ${verb}`, error.message)) } catch {}
    throw error
  }
}
const MOVES = new Set(['start', 'pass', 'skip', 'block', 'wait', 'back', 'reopen'])
// Several records in one call: a triage of eight findings is one conductor turn, not eight,
// and every turn re-reads the whole conversation. In order; the first refusal stops it and the
// output says what landed and what did not run. Stage moves stay one per call.
const TASK_FIELDS = ['status', 'title', 'tier', 'files', 'steps', 'friction', 'returns', 'commit']
const BATCHABLE = ['finding', 'put', 'task', 'note', 'review', 'angles', 'checks', 'quality', 'mutant']
function batch(root, args) {
  let ops = null
  try { ops = JSON.parse(args[0]) } catch {}
  Array.isArray(ops) && ops.length && ops.every(o => Array.isArray(o) && o.length && o.every(a => typeof a === 'string')) ||
    fail('usage: loop.mjs batch \'[["finding","r1","parked","<why>"],["put","tasks","<json>"]]\' (an array of commands, each as its words)')
  const other = ops.find(o => !BATCHABLE.includes(o[0]))
  if (other) fail(`batch takes ${BATCHABLE.join(', ')}; "${other[0]}" is its own call`)
  const label = (o, i) => `op ${i + 1} (${o.slice(0, 2).join(' ')})`
  for (const [i, [verb, ...args]] of ops.entries()) {
    const started = Date.now()
    try {
      command(root, load(root), verb, args)
      record(root, 'cli', { verb, outcome: 'accepted', args, batch: i + 1, elapsed_ms: Date.now() - started })
    } catch (error) {
      record(root, 'cli', { verb, outcome: 'rejected', reason: error.message, args, batch: i + 1, elapsed_ms: Date.now() - started })
      try { emit(root, frictionEvent('refused', current(load(root)), `loop.mjs ${verb}`, error.message)) } catch {}
      const rest = ops.slice(i + 1).map((o, j) => label(o, i + 1 + j))
      fail([`${i} of ${ops.length} recorded`, `${label(ops[i], i)} refused: ${error.message}`, rest.length ? `not run: ${rest.join(', ')}` : null].filter(Boolean).join('\n'))
    }
  }
  console.log(`${ops.length} of ${ops.length} recorded`)
}
// The board runs from here on, and the address is in the output the agent just read.
function tellBoard(root, needs) {
  if (!root) return
  const line = boardLine(ensureBoard(root), needs)
  if (line) console.log(`\n${needs ? 'End your message to the human with this line, word for word' : 'Tell the human, on a line of its own'}:\n${line}`)
  else if (!process.env.STORY_LOOP_NO_BOARD) console.log(`\nThe board did not start. Start it and give the human its address: node ${join(dirname(fileURLToPath(import.meta.url)), '..', 'board', 'server.mjs')} --root "${root}"`)
}

// Verify that already ran or runs on inputs that just changed (check list, environment)
// runs again: reopened while its parallel group is still going, otherwise left for the
// staleness rules to stop publication. Never stays passed on the old inputs.
function reopenVerify(run, reason) {
  const st = run.stages.verify.status
  if (st === 'pending') return run
  return active(run).includes('verify') || groupOf('verify').includes(current(run)) ? move(run, 'reopen', 'verify', null, reason) : run
}

function command(root, run, verb, args) {
  if (verb === 'inbox') {
    const open = readInbox(root, run).filter(n => n.status !== 'done')
    return console.log(open.length ? handover(run, open) : 'no open notes')
  }
  if (verb === 'await-human') {
    const i = args.indexOf('--minutes')
    const minutes = i < 0 ? undefined : Number(args[i + 1])
    minutes === undefined || (Number.isFinite(minutes) && minutes > 0) || fail('--minutes needs a positive number')
    const { outcome, text } = awaitHuman(root, run, { minutes })
    if (outcome === 'answered') return console.log(text)
    if (outcome === 'timeout') { console.log('no answer from the board in time; the stage still waits on the human'); process.exitCode = 3; return }
    if (outcome === 'replaced') return console.log('a newer waiter took over; nothing to do')
    const facts = endedRun(root, run)
    return console.log(`the run ended; nothing to wait for${facts ? `. ${facts}` : ''}`)
  }
  if (verb === 'note') {
    const [sub, id, ...what] = args
    sub === 'done' && id && what.length || fail('usage: loop.mjs note done <id> "<what you did>"')
    return withLock(root, () => {
      const live = load(root)
      const notes = readInbox(root, live)
      notes.some(n => n.id === id) || fail(`no note "${id}"`)
      writeInbox(root, live, notes.map(n => n.id === id ? { ...n, status: 'done', result: what.join(' '), done_at: new Date().toISOString() } : n))
      emit(root, { kind: 'note', text: `note ${id} handled: ${what.join(' ')}` })
      record(root, 'note.done', { note: id })
      console.log(`note ${id} done`)
    })
  }
  // The human's directive given in chat: loop.mjs steer pause | hold <stage> | resume | withdraw <id>.
  if (verb === 'steer') {
    const [kind, target] = args
    ;['pause', 'hold', 'resume', 'withdraw'].includes(kind) || fail('usage: loop.mjs steer pause | hold <stage> | resume | withdraw <id>')
    const out = steer(root, { kind, stage: kind === 'hold' ? target ?? fail('hold names the stage: loop.mjs steer hold <stage>') : undefined, id: target }, 'chat')
    if (out.directive) { console.log(`${out.directive.id} ${steerLabel(out.directive)}: ${out.result === 'same' ? `already ${out.directive.state.replace('_', ' ')}` : out.directive.state.replace('_', ' ')}${out.directive.why ? ` (${out.directive.why})` : ''}`); if (out.result === 'rejected') process.exitCode = 1; return }
    return console.log(out.ended.length ? out.ended.map(d => `${d.id} ${steerLabel(d)}: ${d.state}`).join('\n') : 'nothing to end')
  }
  // A review waiting on people for a while: the run is put away and the checkout freed. It
  // comes back with loop.mjs continue <story> once there is something to answer.
  if (verb === 'park') {
    const why = args.join(' ').trim() || fail('usage: loop.mjs park "<what the review waits on>"')
    current(run) === 'review' && run.stages.review.status === 'waiting' && run.stages.review.waiting_on === 'reviewers' ||
      fail('only a review waiting on its reviewers parks: loop.mjs wait review reviewers "<what is open>" first')
    const parked = withLock(root, () => { const was = load(root); const now = { ...was, parked: { at: new Date().toISOString(), why, pr: run.pr, activity: was.pr_activity ?? null } }; save(root, now)
      // A PR can wait for weeks: the ledger has the run now, and the retro's later line replaces this one.
      try { appendLedger(root, now) } catch (error) { console.error(`loop: the ledger line could not be written (${error.message}); the run is unaffected`) }
      archive(root, now, { ledger: false }); return now })
    const left = Object.values(parked.ops ?? {})
    if (left.length) console.log(`${left.length} helper${left.length === 1 ? ' was' : 's were'} asked to stop (${left.map(o => o.kind).join(', ')}); start the wait again after continuing`)
    return console.log(`run ${parked.story} parked at its review (${why}); this checkout is free.\n` +
      `When there are comments, an approval or a merge: /story-loop continue ${parked.story}   (loop.mjs continue ${parked.story}). The board lists parked runs and what came in.`)
  }
  if (verb === 'end') {
    const ended = withLock(root, () => { const now = load(root); archive(root, now); return now })
    const left = Object.values(ended.ops ?? {})
    if (left.length) console.log(`${left.length} helper${left.length === 1 ? ' was' : 's were'} still working for it (${left.map(o => o.kind).join(', ')}) and asked to stop; anything one still reports is kept under .start-story/${ended.story}/stale/ and counts for nothing`)
    const board = stopBoard(root)
    if (board) console.log(`the board at ${board} was stopped`)
    return console.log(`run ${ended.story} ended; its record is kept in ${runDir(root, ended)}`)
  }
  // The review as an artifact: who reviewed which code under which request, and what they said.
  // The request exists before the reviewer runs (start second_review); an answer is
  // recorded for that request and that code, never stamped with whatever HEAD is later.
  if (verb === 'review') {
    const at = args.indexOf('--request')
    const id = at < 0 ? undefined : args[at + 1]
    const [reviewer, file] = args.filter((_, i) => at < 0 || (i !== at && i !== at + 1))
    const usage = 'loop.mjs review codex|claude|<name> <file with the reviewer\'s output> --request <id from start second_review>'
    reviewer && file || fail(`usage: ${usage}`)
    SLUG.test(reviewer) || fail('the reviewer name is letters, digits, . _ - (codex, claude, angle-security)')
    let output = ''
    try { output = readFileSync(resolve(file), 'utf8') } catch { fail(`cannot read the reviewer's output at ${file}`) }
    output.trim() || fail(`${file} is empty; a review that said nothing still says so`)
    const sha256 = createHash('sha256').update(output).digest('hex')
    // JSON that is not a valid structured review is refused, never read as free text or as "nothing found".
    let data = null
    if (/^\s*[{[]/.test(output)) {
      try { data = JSON.parse(output) } catch (error) { fail(`${file} looks like JSON but does not parse (${error.message}); nothing was recorded, the review is still open`) }
    }
    let restarted = false
    const next = update(root, r => {
      const st = r.stages.second_review
      // The conductor waits on background for the reviewer, so its answer ends that wait; a pause or hold still stands.
      restarted = st.status === 'waiting' && st.waiting_on === 'background' && !holds(r, 'second_review').length
      active(r).includes('second_review') && (st.status === 'running' || restarted) || fail('a review is recorded while second_review is running (loop.mjs start second_review)')
      const request = r.stages.second_review.request ?? fail('this attempt has no review request; run loop.mjs start second_review, then start the reviewer')
      id || fail(`name the request this answer is for (it is ${request.id} now): ${usage}`)
      id === request.id || fail(`that answer is for request "${id}"; the review requested now is "${request.id}". An answer to an earlier request is history, not this review: run the reviewer again on this code`)
      dirtyCode(root) && fail('commit first; a review is recorded for committed code')
      request.tree === headTree(root) || fail(`the code changed since request ${request.id} was made (${request.commit?.slice(0, 7)} then, ${headCommit(root)?.slice(0, 7)} now); that answer reviewed the older code. Run loop.mjs start second_review again and review this code`)
      const earlier = (r.reviews ?? []).find(v => v.sha256 === sha256)
      earlier && fail(`this exact answer is already recorded for request ${earlier.request}; reading an old answer again is not a new review`)
      if (data) { const problem = reviewArtifactProblem(data, request.id); problem && fail(`the structured review is not valid: ${problem}. Nothing was recorded; the review is still open`) }
      if (data?.transcribes && !(r.reviews ?? []).some(v => v.request === request.id && !v.structured && v.sha256 === data.transcribes))
        fail(`it transcribes ${data.transcribes.slice(0, 12)}, but no free-text review of request ${request.id} has that sha256`)
      const n = (r.reviews ?? []).filter(v => v.request === request.id).length
      const kept = join(runDir(root, r), 'reviews', n ? `${request.id}-${n + 1}.${data ? 'json' : 'txt'}` : `${request.id}.${data ? 'json' : 'txt'}`)
      existsSync(kept) && fail(`${kept} is already on record`)
      mkdirSync(dirname(kept), { recursive: true })
      writeFileSync(kept, output)
      // Reviewer ids are only unique within one answer. The same id from an earlier request is another
      // finding (kept apart as <id>@<request>); the same id twice for one request is refused, never merged.
      const recordedBy = new Map((r.reviews ?? []).flatMap(v => (v.sources ?? []).map(src => [src, v.request])))
      const sources = (data ? sourceFindings(reviewer, data) : []).map(f => {
        if (!recordedBy.has(f.id)) return f
        recordedBy.get(f.id) === request.id && fail(`${f.id} is already recorded for request ${request.id}; a second answer for the same request gives its findings new ids. Nothing was recorded`)
        return { ...f, id: `${f.id}@${request.id}` }
      })
      const review = { reviewer, request: request.id, attempt: request.attempt, tree: request.tree, commit: request.commit, sha256, output: kept, at: new Date().toISOString(),
        structured: Boolean(data), ...(data ? { angles: Object.fromEntries(data.angles.map(a => [a.angle, a.status])), sources: sources.map(f => f.id), transcribes: data.transcribes ?? null } : {}) }
      // Source findings become findings to triage, as the reviewer wrote them: none is retyped from memory.
      const known = new Set((r.findings ?? []).flatMap(f => f.sources ?? []))
      let k = (r.findings ?? []).length
      // A finding that points at nothing checkable is settled here when it is minor, and flagged when it claims
      // to be serious (a blocker is rejected only with evidence that it is wrong): see angles.mjs anchorProblem.
      const before = file => { try { gitIn(root)('cat-file', '-e', `${request.merge_base}:${file}`); return true } catch { return false } }
      const added = sources.filter(f => !known.has(f.id)).map(f => {
        let why = anchorProblem(root, f, f.angle)
        // A file this change deleted is still something a finding can be about.
        if (why && /is not in this code$/.test(why) && !f.rule && f.file && before(f.file)) why = null
        return { id: `r${++k}`, source: reviewer, sources: [f.id], severity: f.severity, title: f.title, file: f.file, line: f.line, ...(f.body ? { body: f.body } : {}),
          ...(why && anchorDecides(f.severity) ? { verdict: 'rejected', note: `not sent to triage: ${why}`, auto: 'anchor' } : { verdict: 'open', ...(why ? { anchor: why } : {}) }) }
      })
      // The run's reviewer is the independent one: an angle agent's or the loop's answer does not rename it.
      const independent = reviewRole(data?.transcribes ? (r.reviews ?? []).find(v => v.sha256 === data.transcribes)?.reviewer : reviewer) === 'independent'
      const recorded = { ...r, ...(independent ? { reviewer } : {}), review, reviews: [...(r.reviews ?? []), review], findings: [...(r.findings ?? []), ...added] }
      return restarted ? move(recorded, 'start', 'second_review') : recorded
    })
    const v = next.review
    record(root, 'review.recorded', { reviewer, request: v.request, tree: v.tree, commit: v.commit, sha256, stage: 'second_review', attempt: v.attempt, structured: v.structured, angles: v.angles, sources: v.sources?.length ?? null })
    emit(root, { kind: 'note', text: `review by ${reviewer} recorded for ${v.commit?.slice(0, 7)}${v.structured ? `: ${v.sources.length} finding${v.sources.length === 1 ? '' : 's'}` : ' (free text: transcribe it)'}` })
    console.log(`review by ${reviewer} recorded for ${v.commit?.slice(0, 7)} (request ${v.request})`)
    if (v.structured && v.sources.length) {
      console.log(`${v.sources.length} source finding${v.sources.length === 1 ? '' : 's'} added for triage: loop.mjs finding <id> <verdict> "<note>" (repeats: loop.mjs finding <id> duplicate --of <canonical>)`)
      for (const x of next.findings.filter(x => x.sources?.some(src => v.sources.includes(src))))
        console.log(`  ${x.id} ← ${x.sources.map(src => src.replace(/@.*$/, '')).join(', ')}  ${x.title}${x.auto === 'anchor' ? `  [rejected, ${x.note}]` : x.anchor ? `  [check first: ${x.anchor}]` : ''}`)
    }
    if (!v.structured) console.log(`free text is not read as "no findings": record a structured transcription with "transcribes":"${sha256}" for the same request`)
    if (restarted) {
      const now = next.stages.second_review
      record(root, 'transition', { verb: 'start', stage: 'second_review', attempt: now.attempt ?? 1, outcome: 'accepted', revision: next.revision,
        request: v.request, tree: headTree(root), commit: headCommit(root), base: next.base ?? null, from_status: 'waiting', to_status: 'running', rounds: now.rounds })
      emit(root, { kind: 'stage', stage: 'second_review', verb: 'start', text: 'a review answer arrived' })
      console.log('second_review is running again; if another reviewer is still running, wait again: loop.mjs wait second_review background "<what>"')
    }
    return
  }
  // One task changed by id, without restating the list: loop.mjs task t1 '{"status":"accepted","files":["a.rb"],"steps":[1]}'.
  // Only the fields a task changes over its life; its id and the build round it belongs to stay. `put tasks` lays out the list.
  if (verb === 'task') {
    const [id, json] = args
    let patch = null
    try { patch = JSON.parse(json) } catch {}
    id && patch && typeof patch === 'object' && !Array.isArray(patch) && Object.keys(patch).length ||
      fail('usage: loop.mjs task <id> \'{"status":"accepted","files":["app/…"],"steps":[1]}\' (several: loop.mjs batch \'[["task","t1","{…}"],…]\')')
    'id' in patch || 'attempt' in patch ? fail('a task\'s id and attempt do not change; put tasks lays out the list') : null
    const unknown = Object.keys(patch).filter(k => !TASK_FIELDS.includes(k))
    unknown.length && fail(`task fields are ${TASK_FIELDS.join(', ')}; not ${unknown.join(', ')}`)
    const next = update(root, r => {
      const at = (r.tasks ?? []).findIndex(t => String(t.id) === id)
      at < 0 && fail(`no task "${id}"; the tasks are ${(r.tasks ?? []).map(t => t.id).join(', ') || 'not recorded yet (loop.mjs put tasks …)'}`)
      const tasks = [...r.tasks]
      tasks[at] = { ...tasks[at], ...patch }
      return { ...r, tasks }
    })
    emit(root, { kind: 'note', text: `task ${id} updated` })
    return console.log(`task ${id}: ${Object.keys(patch).join(', ')}. ${next.tasks.filter(t => t.status === 'accepted').length} of ${next.tasks.length} accepted`)
  }
  // The angles a second review must answer; set while it runs. Each must complete or say no_op.
  if (verb === 'angles') {
    args.length && args.every(a => SLUG.test(a)) || fail('usage: loop.mjs angles <angle> [<angle>...]   (standards, security, a repo angle from .devloops)')
    const next = update(root, r => {
      r.stages.second_review.status === 'running' && r.stages.second_review.request || fail('angles are set on the running second review (loop.mjs start second_review)')
      const angles = [...new Set([...(r.stages.second_review.request.angles ?? []), ...args])]
      return { ...r, stages: { ...r.stages, second_review: { ...r.stages.second_review, request: { ...r.stages.second_review.request, angles } } } }
    })
    return console.log(`second review answers these angles: ${next.stages.second_review.request.angles.join(', ')}`)
  }
  // The trusted runner for the contract's verification plan.
  if (verb === 'verification') {
    const [sub, arg, ...why] = args
    if (sub === 'set') {
      let checks
      try { checks = JSON.parse(arg) } catch { fail('usage: loop.mjs verification set \'[{"id":"unit","command":"<command>","version":1}]\'') }
      const problem = verificationPlanProblem(checks); problem && fail(problem)
      const next = update(root, r => {
        const weakened = (r.verification?.checks ?? []).filter(c => !checks.some(n => n.id === c.id && n.command === c.command && n.optional === c.optional && (n.required !== false) === (c.required !== false))).map(c => c.id)
        if (weakened.length) { const problem = unsignedChange(r, `dropping or changing required checks (${weakened.join(', ')})`, why.join(' ')); problem && fail(problem) }
        const changed = JSON.stringify(r.verification?.checks ?? null) !== JSON.stringify(checks)
        return changed ? { ...r, verification: { checks, revision: (r.verification?.revision ?? 0) + 1, records: {}, set_at: new Date().toISOString() } } : undefined
      })
      return console.log(`verification plan revision ${next.verification?.revision ?? 0}: ${checks.map(c => c.id).join(', ') || 'no checks'}`)
    }
    if (sub === 'run') {
      const check = run.verification?.checks?.find(c => c.id === arg) ?? fail(`no check "${arg}" in the verification plan (loop.mjs verification set …)`)
      dirty(root) && fail('commit first; a verification check runs on committed code')
      const tree = headTree(root), commit = headCommit(root), revision = run.verification.revision, key = runKey(run)
      const started_at = new Date().toISOString()
      const r = spawnSync('sh', ['-c', check.command], { cwd: root, encoding: 'utf8', timeout: 30 * 60_000, maxBuffer: 64 << 20 })
      const exit = r.status ?? (r.signal ? `signal ${r.signal}` : 'did not run')
      const output = sanitizeOutput(`${r.stdout ?? ''}${r.stderr ?? ''}`, 4000)
      const dir = join(runDir(root, run), 'verification')
      mkdirSync(dir, { recursive: true })
      const artifact = join(dir, `${check.id}-${Date.now()}.log`)
      writeFileSync(artifact, output)
      const moved = headTree(root) !== tree || dirty(root)
      const rec = { id: check.id, version: check.version ?? 1, revision, command: check.command, tree, commit, exit: moved ? 'code moved while it ran' : exit, started_at, ended_at: new Date().toISOString(), artifact }
      update(root, x => runKey(x) === key && x.verification?.revision === revision ? { ...x, verification: { ...x.verification, records: { ...x.verification.records, [check.id]: rec } } } : fail('the run or verification plan changed while the check ran; run it again'))
      record(root, 'verification.run', { check: check.id, outcome: rec.exit === 0 ? 'pass' : 'fail', tree, commit, exit: rec.exit })
      console.log(`${check.id}: ${rec.exit === 0 ? 'passed' : `FAILED (${rec.exit})`} on ${commit?.slice(0, 7)}\n${output.slice(-1500)}`)
      if (rec.exit !== 0) process.exitCode = 1
      return
    }
    fail('usage: loop.mjs verification set \'[…]\' | verification run <id>')
  }
  // A mutant that did not die, or a changed file that was not mutated, stands only with a reason.
  if (verb === 'mutant') {
    const [sub, key, ...why] = args
    sub === 'accept' && key && why.length || fail('usage: loop.mjs mutant accept <mutant id | file> "<why it stands>"')
    const reason = why.join(' ')
    update(root, r => {
      const m = r.evidence?.mutants ?? fail('no mutation results yet (run mutate.mjs)')
      const isFile = !(key in (m.outcomes ?? {})) && (m.scope ?? []).includes(key)
      key in (m.outcomes ?? {}) || isFile || fail(`"${key}" is neither a mutant id nor a changed source file of these results`)
      // Remember file-level waivers keyed by exact git blob SHA so later rounds do not re-ask for unchanged files.
      let waivers = r.mutant_file_waivers
      if (isFile) {
        try {
          const sha = gitIn(root)('rev-parse', `HEAD:${key}`).trim()
          if (sha) waivers = { ...(waivers ?? {}), [key]: { sha, reason, at: new Date().toISOString() } }
        } catch {}
      }
      return { ...r, ...(waivers ? { mutant_file_waivers: waivers } : {}), evidence: { ...r.evidence, mutants: { ...m, dispositions: { ...m.dispositions, [key]: reason } } } }
    })
    emit(root, { kind: 'note', text: `mutant ${key} accepted: ${reason}` })
    return console.log(`${key} accepted`)
  }
  // The walkthrough for the code that is HEAD now; the board shows it, the report gate asks for it.
  // --check validates the files without recording anything (read-only: workers may run it to self-check).
  if (verb === 'walkthrough') {
    const checkOnly = args.includes('--check')
    const restArgs = args.filter(a => a !== '--check')
    const mi = restArgs.indexOf('--map')
    const [file] = restArgs.filter((_, i) => mi < 0 || (i !== mi && i !== mi + 1))
    file || fail('usage: loop.mjs walkthrough [--check] <walkthrough.json> [--map <map.json>]')
    const read = (path, what) => { try { return JSON.parse(readFileSync(resolve(path), 'utf8')) } catch (error) { fail(`cannot read the ${what} at ${path} (${error.message})`) } }
    const w = read(file, 'walkthrough')
    if (mi >= 0) w.map = read(restArgs[mi + 1] ?? fail('--map needs a file'), 'map')
    if (!checkOnly) dirtyCode(root) && fail('commit first; a walkthrough explains committed code')
    // Reviewing the structure is the point of the standard and heavy lanes; a light change may go without.
    w.map === undefined && ['standard', 'heavy'].includes(run.lane?.lane) &&
      fail(`the ${run.lane.lane} lane needs the map of how this was built (stages/map.md): loop.mjs walkthrough ${file} --map <map.json>`)
    const problem = walkthroughProblem(w, changedRanges(root, run.base), { exists: inCheckout(root), planned: readSignoff(root, run)?.map ?? null, catalog: catalog(root) })
    problem && fail(problem)
    if (checkOnly) return console.log('walkthrough valid')
    const stamp = { tree: headTree(root), commit: headCommit(root), merge_base: subjectOf(root, run).merge_base, at: new Date().toISOString() }
    const kept = join(runDir(root, run), 'walkthrough.json')
    mkdirSync(dirname(kept), { recursive: true })
    writeFileSync(kept, JSON.stringify({ ...w, ...stamp }, null, 2) + '\n')
    // What the catalog lacked goes to the ledger with the run: a gap seen twice is an entry worth writing.
    update(root, r => ({ ...r, walkthrough: stamp, catalog_gaps: (w.map?.gaps ?? []).map(g => g.name) }))
    emit(root, { kind: 'note', text: `walkthrough written for ${stamp.commit?.slice(0, 7)}` })
    return console.log(`walkthrough recorded for ${stamp.commit?.slice(0, 7)}; the board shows it under Understand this change`)
  }
  // The page the human approves, shown by the board while the contract waits on them.
  // A new version keeps the one before it, so the page can mark what changed.
  if (verb === 'signoff') {
    const [file] = args
    file || fail('usage: loop.mjs signoff <signoff.json>')
    // The human approved in the chat, not on the board: their words are recorded for the version they were asked about.
    if (file === '--approved') {
      const words = args.slice(1).join(' ').trim()
      words.match(/^human:\s*\S/i) || fail('usage: loop.mjs signoff --approved "human: <their words>" (only for an approval given in the chat; a click on the board records itself)')
      run.stages.contract.status === 'passed' && fail('the contract is signed already')
      const rev = run.signoff?.revision
      rev && run.signoff.asked === rev || fail(`sign-off version ${rev ?? 1} was not put to the human yet: loop.mjs wait contract human "sign-off, version ${rev ?? 1}" first`)
      const answered = signoffApproval(root, run)
      if (answered?.via === 'board' && answered.verdict === 'yes') return console.log(`the human approved version ${rev} on the board; nothing to record`)
      answered?.via === 'board' && fail(`the human asked for changes to version ${rev} on the board, and a chat approval does not overrule that: rework the plan, record it again (loop.mjs signoff <file>) and put the new version to them`)
      update(root, r => ({ ...r, signoff: { ...r.signoff, approved: { revision: rev, words, at: new Date().toISOString() } } }))
      emit(root, { kind: 'note', text: `sign-off version ${rev} approved in the chat (the conductor's record)` })
      return console.log(`recorded: the human approved version ${rev} in the chat. The report says the approval is your record of their words.`)
    }
    let s
    try { s = JSON.parse(readFileSync(resolve(file), 'utf8')) } catch (error) { fail(`cannot read the sign-off at ${file} (${error.message})`) }
    run.stages.contract.status === 'passed' && fail('the contract is signed; what was signed does not change afterwards')
    const problem = signoffProblem(s, { exists: inCheckout(root), catalog: catalog(root) })
    problem && fail(problem)
    const kept = join(runDir(root, run), 'signoff.json')
    mkdirSync(dirname(kept), { recursive: true })
    // A decision the human saw and that now reads otherwise was changed at sign-off: the run keeps
    // what the plan first proposed, for the report and for the next plan (ledger --decisions).
    const seen = run.signoff?.revision && run.signoff.asked === run.signoff.revision ? readSignoff(root, run)?.decisions ?? [] : []
    const changed = (s.decisions ?? []).flatMap(d => {
      const proposed = run.signoff?.changed?.find(c => c.title === d.title)?.proposed ?? seen.find(b => b.title === d.title)?.chose
      return proposed && proposed !== d.chose ? [{ title: d.title, proposed, chose: d.chose }] : []
    })
    if (existsSync(kept)) copyFileSync(kept, join(runDir(root, run), 'signoff.prev.json'))
    const next = update(root, r => ({ ...r, signoff: { revision: (r.signoff?.revision ?? 0) + 1, at: new Date().toISOString(), ...(changed.length ? { changed } : {}) } }))
    writeFileSync(kept, JSON.stringify({ ...s, ...next.signoff }, null, 2) + '\n')
    emit(root, { kind: 'note', text: `sign-off page written (version ${next.signoff.revision})` })
    return console.log(`sign-off version ${next.signoff.revision} recorded; the board shows it. Now: loop.mjs wait contract human "sign-off, version ${next.signoff.revision}", and give the human the board link, nothing else`)
  }
  // The story as its source has it now, against the text the plan was signed on.
  if (verb === 'story') {
    const mode = args[0]
    if (mode === '--accept' || mode === '--unavailable') {
      const words = args.slice(1).join(' ').trim()
      if (mode === '--accept') {
        /^human:\s*\S/i.test(words) || fail('usage: loop.mjs story --accept "human: <their words>" (the human read the change and the plan still holds)')
        const last = run.story_checks?.at(-1)
        last?.result === 'changed' || fail('nothing to accept: the last story check did not find a change (loop.mjs story)')
        update(root, r => ({ ...r, story_text: { digest: last.digest, at: new Date().toISOString(), accepted: words }, story_checks: [...r.story_checks, { ...last, result: 'accepted', words, at: new Date().toISOString() }] }))
        emit(root, { kind: 'note', text: `story change accepted: ${words}` })
        return console.log('the changed story is the one the run now stands on')
      }
      words || fail('usage: loop.mjs story --unavailable "<why the story cannot be read: the error>"')
      run.story_text?.digest && fail('the story was read before; read it again (loop.mjs story), or record why it cannot be read now from a stage after the contract')
      update(root, r => ({ ...r, story_text: { unavailable: words, at: new Date().toISOString() } }))
      return console.log('recorded: the story could not be read, so no stage can tell whether it changed. The report says so.')
    }
    mode && fail('usage: loop.mjs story | story --accept "human: <their words>" | story --unavailable "<why>"')
    let now
    try { now = fetchStory(run) } catch (error) {
      fail(`the story could not be read (${String(error.stderr || error.message).trim().split('\n').at(-1)}). Fix that, or record it: loop.mjs story --unavailable "<the error>"`)
    }
    const digest = storyDigest(now)
    const at = new Date().toISOString()
    if (!run.story_text?.digest) {
      update(root, r => ({ ...r, story_text: { digest, at, title: now.title.slice(0, 200) } }))
      return console.log(`story read: "${now.title}" is the text the plan is signed on`)
    }
    const result = digest === run.story_text.digest ? 'same' : 'changed'
    const stage = current(run)
    update(root, r => ({ ...r, story_checks: [...(r.story_checks ?? []), { at, stage, attempt: r.stages[stage]?.attempt ?? 1, digest, result }] }))
    record(root, 'story.check', { stage, result })
    if (result === 'same') return console.log('the story is unchanged since the sign-off')
    emit(root, { kind: 'note', text: 'the story changed since the sign-off' })
    console.log(`the story CHANGED since the sign-off: "${now.title}". Read it, then ask the human whether the plan still holds:\n` +
      `loop.mjs wait ${stage} human "critical: the story changed since sign-off: <what changed>; does the plan still hold?"\n` +
      'A yes: loop.mjs story --accept "human: <their words>". A no: the plan changes, which is a new contract.')
    process.exitCode = 1
    return
  }
  if (verb === 'last-setup') {
    const last = lastSetup(root)
    return console.log(last ? JSON.stringify(last) : 'no earlier run in this checkout; ask every setup question')
  }
  // A slop signal that stays in the diff stands only with a reason, like a surviving mutant.
  if (verb === 'quality') {
    const [sub, key, ...why] = args
    sub === 'accept' && key && why.length || fail('usage: loop.mjs quality accept <signal id> "<why it stands>"')
    update(root, r => {
      const q = r.evidence?.quality ?? fail('no quality results yet (run quality.mjs)')
      key in (q.flags ?? {}) || fail(`"${key}" is not a signal of these results`)
      // The lane's size was the human's sign-off: going over it is their decision at the human review, listed first in the report.
      return { ...r, evidence: { ...r.evidence, quality: { ...q, dispositions: { ...q.dispositions, [key]: why.join(' ') } } } }
    })
    emit(root, { kind: 'note', text: `quality signal ${key} accepted: ${why.join(' ')}` })
    return console.log(`${key} accepted`)
  }
  if (verb === 'checks') {
    const [sub, raw, ...why] = args
    sub === 'set' && raw || fail('usage: loop.mjs checks set \'[{"id":"1-desktop","step":1,"case":"desktop"}, …]\' ["human: <their words>"]')
    let checks
    try { checks = JSON.parse(raw) } catch { fail('checks must be JSON') }
    const problem = checksProblem(checks)
    problem && fail(problem)
    const next = update(root, r => {
      const at = ids().indexOf(current(r) ?? ids().at(-1))
      at > ids().indexOf('verify') && fail('verify already passed on the old list; go back to build first')
      const dropped = (r.checks ?? []).map(c => c.id).filter(id => !checks.some(c => c.id === id))
      if (dropped.length) { const problem = unsignedChange(r, `dropping approved checks (${dropped.join(', ')})`, why.join(' ')); problem && fail(problem) }
      const out = { ...r, checks, checks_revision: (r.checks_revision ?? 0) + 1 }
      return reopenVerify(out, 'the approved check list changed')
    })
    emit(root, { kind: 'note', text: `check list set: ${checks.length} check${checks.length === 1 ? '' : 's'} (revision ${next.checks_revision})` })
    return console.log(`${checks.length} checks set`)
  }
  // One finding changed without restating the list: loop.mjs finding <id> <verdict> "<note>" [--commit <sha>] [--severity <s>]
  if (verb === 'finding') {
    // A reviewer's own id (st1, or codex/standards/st1) names the loop's finding when exactly one carries it,
    // the current review request's findings first.
    const byReviewerId = (r, given) => {
      const plain = src => src.replace(/@.*$/, '')
      const matches = list => list.filter(x => (x.sources ?? []).some(src => plain(src) === given || plain(src).endsWith(`/${given}`)))
      const current = new Set((r.reviews ?? []).filter(v => v.request === r.stages.second_review?.request?.id).flatMap(v => v.sources ?? []))
      const all = matches(r.findings ?? [])
      const now = all.filter(x => x.sources.some(src => current.has(src)))
      const hits = now.length ? now : all
      hits.length || fail(`no finding "${given}"; the loop's ids are r1, r2, …. A reviewer's own id becomes one when its answer is recorded: loop.mjs review <reviewer> <file> --request <id>. Findings of your own: loop.mjs put findings`)
      hits.length === 1 || fail(`${given} names ${hits.length} findings: ${hits.map(x => `${x.id} (${x.sources.map(plain).join(', ')})`).join(', ')}; give the loop's id`)
      console.log(`${given} is ${hits[0].id}`)
      return hits[0]
    }
    const opt = name => { const i = args.indexOf(`--${name}`); return i < 0 ? undefined : args[i + 1] }
    let [id, verdict, ...rest] = args.filter((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'))
    id && verdict || fail('usage: loop.mjs finding <id> <open|fix_requested|fixed|rejected|parked> "<note>" [--commit <sha>] [--severity <s>] [--introduced yes|no] [--impact "<what it means, plain words>"] [--fix-cost "<what a fix costs>"] | finding <id> duplicate --of <canonical>')
    VERDICTS.includes(verdict) || fail(`verdict is one of: ${VERDICTS.join(', ')}`)
    opt('introduced') === undefined || ['yes', 'no'].includes(opt('introduced')) || fail('--introduced is yes (this change caused it) or no (it was there before)')
    // A fix is a commit on this branch, not on the base: one that does not exist, or that the base already has, fixed nothing here.
    if (verdict === 'fixed' && opt('commit')) {
      const git = gitIn(root)
      try { git('cat-file', '-e', `${opt('commit')}^{commit}`) } catch { fail(`no commit "${opt('commit')}" in this repository`) }
      try { git('merge-base', '--is-ancestor', opt('commit'), 'HEAD') } catch { fail(`${opt('commit')} is not in this branch's history; name the commit that fixed it`) }
      let onBase = true
      try { git('merge-base', '--is-ancestor', opt('commit'), diffBase(git, run.base)) } catch { onBase = false }
      onBase && fail(`${opt('commit')} is already on the base branch; it is not this change's fix`)
      args[args.indexOf('--commit') + 1] = git('rev-parse', `${opt('commit')}^{commit}`)
    }
    update(root, r => {
      const f = (r.findings ?? []).find(x => x.id === id) ?? byReviewerId(r, id)
      id = f.id
      const next = { ...f, verdict, ...(rest.length ? { note: rest.join(' ') } : {}), ...(opt('commit') ? { commit: opt('commit') } : {}), ...(opt('severity') ? { severity: opt('severity') } : {}),
        ...(opt('introduced') ? { introduced: opt('introduced') === 'yes' } : {}),
        ...(opt('impact') ? { impact: opt('impact').slice(0, 400) } : {}), ...(opt('fix-cost') ? { fix_cost: opt('fix-cost').slice(0, 400) } : {}) }
      // A repeat keeps its sources and points at the canonical finding, whose triage then answers for both.
      if (verdict === 'duplicate') {
        const of = opt('of') ?? fail('a duplicate names the canonical finding: loop.mjs finding <id> duplicate --of <canonical>')
        const canonical = r.findings.find(x => x.id === of && x.id !== id) ?? fail(`no other finding "${of}"`)
        canonical.verdict === 'duplicate' && fail(`${of} is a duplicate itself; name the canonical finding`)
        next.duplicate_of = of
        // The canonical answers for the repeat, so it carries the graver of the two severities.
        const rank = sev => SEVERITY.indexOf(sev)
        if (rank(next.severity) >= 0 && (rank(canonical.severity) < 0 || rank(next.severity) < rank(canonical.severity)))
          r = { ...r, findings: r.findings.map(x => x.id === of ? { ...x, severity: next.severity } : x) }
      } else delete next.duplicate_of
      return { ...r, findings: r.findings.map(x => x.id === id ? next : x) }
    })
    emit(root, { kind: 'note', text: `finding ${id}: ${verdict}` })
    return console.log(`finding ${id} ${verdict}`)
  }
  if (verb === 'put') {
    const replace = args.includes('--replace')
    const [key, raw, ...why] = args.filter(a => a !== '--replace')
    key === 'reviewer' && fail('a review is recorded with its output: loop.mjs review <reviewer> <file>')
    PUT_KEYS.has(key) || fail(`put takes one of: ${[...PUT_KEYS].join(', ')}`)
    // Lists and objects are JSON; a name stays the string it was typed as ("7.0" is not 7).
    let value = raw
    if (JSON_KEYS.has(key)) try { value = JSON.parse(raw) } catch { /* refused below by the key's own check */ }
    if (key === 'base' && value) {
      const git = gitIn(root)
      try { git('rev-parse', '--verify', '--quiet', `${diffBase(git, value)}^{commit}`) } catch { fail(`the base "${value}" does not resolve here (neither origin/${baseName(value)} nor ${value}); fetch it first: git fetch origin ${baseName(value)}`) }
    }
    if (key === 'environment') { const problem = environmentProblem(value); problem && fail(problem) }
    if (key === 'required_checks') Array.isArray(value) && value.every(n => typeof n === 'string' && n.trim()) || fail('required_checks is a JSON list of check names, e.g. \'["rspec","lint"]\', or \'[]\' for none')
    if (key === 'lane') { const problem = laneProblem(value); problem && fail(problem) }
    if (key === 'lessons') {
      Array.isArray(value) || fail('lessons is a JSON list, \'[]\' when nothing was corrected')
      // The slugs are a closed vocabulary: a new spelling of a known mistake hides its recurrence from the ledger.
      const known = [...new Set(readLedger(root).flatMap(e => (e.lessons ?? []).map(l => l.pattern)).filter(Boolean))]
      const unknown = [...new Set(value.filter(l => l?.pattern && l.new !== true && !known.includes(l.pattern)).map(l => l.pattern))]
      unknown.length && fail(`the ledger knows no pattern ${unknown.join(', ')}; reuse a known slug, or mark the lesson "new": true when it is a kind of mistake no run here has had. ` +
        (known.length ? `Known slugs, nearest first: ${known.sort((a, b) => editDistance(unknown[0], a) - editDistance(unknown[0], b)).slice(0, 20).join(', ')}` : 'The ledger has no lessons yet: every slug is new'))
    }
    if (key === 'friction') { const problem = frictionProblem(value); problem && fail(problem) }
    if (key === 'cleanup') {
      const problem = cleanupProblem(value); problem && fail(problem)
      // Where to see each one, from the run, so an issue filed after the run ended still points at it.
      const q = run.evidence?.quality
      value = value.map(c => {
        if (c.where) return c
        const f = (run.findings ?? []).find(x => String(x.id) === c.from)
        const where = c.from.startsWith('flag:') ? `the feature flag ${c.from.slice(5)}` : q?.flags?.[c.from] ? `${q.flags[c.from].file}:${q.flags[c.from].line}` : f ? `${f.file ?? 'no file'}${f.line ? `:${f.line}` : ''} (${f.title ?? f.id})` : null
        return where ? { ...c, where } : c
      })
    }
    // The blind acceptance tests: written from the Test Steps alone, committed before the build. Later changes to them are a quality signal.
    if (key === 'acceptance') {
      value && typeof value.commit === 'string' && Array.isArray(value.files) && value.files.length && value.files.every(f => typeof f === 'string') ||
        fail('acceptance is {"commit":"<sha of the commit that added them>","files":["spec/…"]}')
      const git = gitIn(root)
      try { value = { ...value, commit: git('rev-parse', `${value.commit}^{commit}`) } } catch { fail(`no commit "${value.commit}"`) }
      for (const f of value.files) { try { git('cat-file', '-e', `${value.commit}:${f}`) } catch { fail(`${f} is not in ${value.commit.slice(0, 7)}`) } }
      run.acceptance && run.acceptance.commit !== value.commit && fail('the acceptance tests are recorded already; a change to them is a quality signal, not a new record')
    }
    // The board links the story title to it: a web page only.
    if (key === 'story_url') urlOf(value) || fail('story_url is the story\'s web link (http or https): the Shortcut story\'s app_url or the GitHub issue URL')
    if (key === 'web_guidance') /^human:\s*\S/i.test(String(value)) || fail('web_guidance is set by the hook when the modern-web-guidance skill runs; put it only on the human\'s word: put web_guidance "human: <why it is not used>"')
    if (key === 'evidence_sharing') ['pr', 'artifact', 'none'].includes(value) || fail('evidence_sharing is pr (screenshots attached to the PR), artifact (a private page linked from the report) or none')
    let dropped = false
    update(root, r => {
      key === 'branch' && r.branch && r.branch !== value && r.pushed &&
        fail(`the story branch is "${r.branch}" and was published; it does not change mid-run`)
      key === 'repo' && r.repo && r.repo !== value && fail(`this run belongs to ${r.repo}; the repository does not change mid-run`)
      if (key === 'lane' && r.lane?.lane && r.lane.lane !== value?.lane) { const problem = unsignedChange(r, `moving the story from the ${r.lane.lane} lane to ${value?.lane}`, why.join(' ')); problem && fail(problem) }
      if (key === 'tasks' || key === 'findings') {
        Array.isArray(value) || fail(`${key} is a JSON list`)
        value.every(x => x && typeof x === 'object' && !Array.isArray(x) && x.id != null && x.id !== '') || fail(`every entry of ${key} is an object with an id`)
        const ids = new Set(value.map(x => x?.id))
        const lost = (r[key] ?? []).map(x => x.id).filter(id => !ids.has(id))
        lost.length && !replace && fail(`this list leaves out recorded ${key} (${lost.join(', ')}); give the whole list, change one finding with loop.mjs finding <id> …, or drop them on purpose with --replace`)
        // A reviewer's finding is a fact on record: it is settled (rejected with a note, a duplicate), never deleted.
        if (key === 'findings') {
          const kept = new Set(value.flatMap(x => Array.isArray(x?.sources) ? x.sources : []))
          const dropped = (r.findings ?? []).flatMap(x => x.sources ?? []).filter(src => !kept.has(src))
          dropped.length && fail(`this list drops reviewer findings ${dropped.slice(0, 5).join(', ')}; a source finding stays on record: settle it with loop.mjs finding <id> rejected "<why>" or mark it a duplicate`)
        }
      }
      if (key === 'tasks') {
        // The build round a task belongs to: verify reruns only the steps this round's tasks name for the files they changed.
        const had = new Map((r.tasks ?? []).map(t => [t.id, t]))
        value = value.map(t => ({ ...t, attempt: t.attempt ?? had.get(t.id)?.attempt ?? r.stages.build.attempt ?? 1 }))
      }
      let next = { ...r, [key]: value }
      if (key === 'environment' && JSON.stringify(r.environment) !== JSON.stringify(value)) next = reopenVerify(next, 'the environment changed')
      // The human approved a list for one repository and one base branch; it says nothing about another.
      if (key === 'required_checks') {
        r.repo && r.base || fail('record the repository and the base branch first (loop.mjs put base <branch>); the list is approved for that base')
        next.required_checks_for = { repo: r.repo, base: baseName(r.base), at: new Date().toISOString() }
      }
      if ((key === 'base' || key === 'repo') && r[key] && baseName(r[key]) !== baseName(value)) {
        dropped = Array.isArray(r.required_checks)
        delete next.required_checks; delete next.required_checks_for; delete next.ci
      }
      return next
    })
    emit(root, { kind: 'note', text: `${key} updated` })
    if (dropped) console.log(`the required checks the human named were approved for the old ${key}; they are dropped. Ask again for this one: loop.mjs put required_checks '[…]'`)
    // A new base can change the diff: every diff-scoped result is decided again against it.
    if (key === 'base') for (const [id, why] of Object.entries(gateProblems(root, load(root)))) console.log(`NOT CURRENT: ${id}: ${why}`)
    return console.log(`${key} set`)
  }
  // Compound moves that stay one CLI call (and one conductor turn):
  //   loop.mjs start second_review test_review verify     — start siblings of one parallel group together
  //   loop.mjs pass quality "lint clean" --start second_review test_review verify  — pass, then start next
  if (verb === 'start' && args.length > 1) {
    const stages = args
    const grp = groupOf(stages[0])
    stages.every(s => grp.includes(s)) && new Set(stages).size === stages.length ||
      fail(`start takes one stage, or distinct stages of the same parallel group (${grp.join(', ')})`)
    // Check steering holds across all listed stages first so a held sibling leaves nothing half-started.
    let heldAll = []
    update(root, r => {
      const h = stages.flatMap(s => holds(r, s))
      if (!h.length) return undefined
      heldAll = [...new Map(h.map(d => [d.id, d])).values()]
      return takeEffect(r, heldAll)
    })
    if (heldAll.length) {
      for (const d of heldAll.filter(d => d.state === 'queued')) emit(root, { kind: 'steer', id: d.id, state: 'in_effect', text: `Steering ${d.id}, ${steerLabel(d)}: in effect` })
      const tag = heldAll.map(d => `${d.id} ${steerLabel(d)}`).join(', ')
      fail(`${stages.join(', ')} do not start: the human steered the run (${tag}). Stop here: loop.mjs wait ${stages[0]} human "paused from the board (${heldAll.map(d => d.id).join(', ')})", ` +
        'then loop.mjs await-human in the background and end your turn. Resume on the board releases it and wakes you')
    }
    for (const s of stages) command(root, load(root), 'start', [s])
    return
  }
  if (verb === 'pass') {
    const si = args.indexOf('--start')
    if (si >= 0) {
      const passArgs = args.slice(0, si)
      const nextStages = args.slice(si + 1)
      nextStages.length || fail('usage: loop.mjs pass <stage> "<reason>" --start <next stage> [<sibling>…]')
      command(root, run, 'pass', passArgs)
      // If passing ended the run (retro), there is nothing left to start.
      if (!existsSync(paths(root).active)) return
      return command(root, load(root), 'start', nextStages)
    }
  }
  // wait and back take a second positional (who / target) before the reason.
  const [stage, ...rest] = args
  const arg = verb === 'wait' || verb === 'back' ? rest.shift() : undefined
  // A question to the human may come as a card: wait <stage> human "<question>" --card <card.json>.
  let card
  const ci = verb === 'wait' ? rest.indexOf('--card') : -1
  if (ci >= 0) {
    const [, file] = rest.splice(ci, 2)
    arg === 'human' || fail('only a question to the human has a card')
    try { card = JSON.parse(readFileSync(resolve(file ?? fail('--card needs the card file')), 'utf8')) } catch (error) { fail(`cannot read the card at ${file} (${error.message})`) }
    const problem = cardProblem(card)
    problem && fail(problem)
    card = { stands: card.stands, options: card.options.map(x => ({ label: x.label, then: x.then, ...(x.default === true ? { default: true } : {}) })) }
  }
  const reason = rest.join(' ') || undefined
  MOVES.has(verb) || fail(unknownVerb(verb))
  // Steering: checked atomically inside the same lock as the move so a directive arriving right before start/skip is never missed.
  let before, held = []
  const next = update(root, r => {
    if ((verb === 'start' || verb === 'skip') && holds(r, stage).length) {
      held = holds(r, stage)
      return takeEffect(r, held)
    }
    before = r.stages[stage]
    if (verb === 'skip') { const problem = skipProblem(root, r, stage, reason); problem && fail(`${stage} cannot be skipped: ${problem}`) }
    if (verb === 'pass') {
      const report = stage === 'verify' ? verifyReport(root, r) : null
      const problem = passProblem(root, r, stage)
      if (report) record(root, 'verify.report', { stage, attempt: r.stages.verify.attempt ?? 1, request: report.request, outcome: problem ? 'rejected' : 'accepted', reason: problem,
        accepted: report.accepted, total: report.total, results_request: report.results_request, provenance: report.provenance, rows: report.rows })
      problem && fail(`${stage} cannot pass: ${problem}`)
    }
    // Once the sign-off page exists, a yes at the contract approves that page: no other question shares it.
    card && stage === 'contract' && r.signoff?.revision && fail('the contract has a sign-off page, and an answer there approves it: put the question on the page (a decision, or a setup row with "ask") and record it again')
    const moved = move(r, verb, stage, arg, reason)
    if (card) moved.stages[stage].card = card
    // How the plan was approved stays with the run, for the report: the board's record of the click, or the conductor's record of a chat answer.
    if (verb === 'pass' && stage === 'contract') {
      const { via, at, words } = signoffApproval(root, r)
      moved.signoff = { ...moved.signoff, approval: { via, at, ...(words ? { words } : {}) } }
    }
    if (verb === 'start' && stage === 'verify') {
      // The request exists before the browser runs; results are checked against it, never stamped afterwards.
      dirtyCode(root) && fail('verify starts on committed code; the checkout has uncommitted changes outside tests')
      const env = r.environment ?? fail('record where the browser will test, and what ties it to this code, before verify starts: ' +
        'loop.mjs put environment \'{"url":"http://127.0.0.1:3000","kind":"local","server":"<how it was started from this checkout>"}\' ' +
        '(a deployment: "kind":"remote" with "revision":"<the commit it reports>")')
      const head = headCommit(root) ?? fail('not a git checkout')
      // A deployment that reports another commit serves other code: its checks would say nothing about this one.
      env.revision !== undefined && !head.startsWith(String(env.revision).toLowerCase()) &&
        fail(`the environment ${env.url} reports revision ${env.revision}, but the code under review is ${head.slice(0, 12)}; the browser would test other code. Deploy this commit there and record its revision, or use a local server started from this checkout`)
      const request = verifyRequest(r, headTree(root) ?? fail('not a git checkout'), head)
      const prior = r.verify_prior
      const plan = verifyCarry({ checks: r.checks ?? [], checksRevision: r.checks_revision ?? 0, environment: env.url,
        prior, delta: prior ? changedSince(root, prior.commit)?.files ?? null : null, tasks: r.tasks ?? [], attempt: r.stages.build.attempt ?? 1 })
      const same = readResultsFile(root, r)?.request === request.id
      if (!same) archiveAttempt(root, r, `${request.attempt}-superseded`)
      // Restarting under the same request keeps what is in the file; a new request carries over afresh.
      request.carried = same ? (r.stages.verify.request?.carried ?? []) : plan.carry.length ? carryOver(root, r, request, prior, plan.carry) : []
      request.plan = { why: plan.why, rerun: (r.checks ?? []).map(c => c.id).filter(id => !request.carried.includes(id)) }
      moved.stages.verify.request = request
    }
    if (verb === 'start' && stage === 'second_review') {
      // Made before the reviewer is started: the code it is asked to review, under an id no earlier answer can carry.
      dirtyCode(root) && fail('the second review starts on committed code; the checkout has uncommitted changes outside tests')
      const attempt = r.stages.second_review.attempt ?? 1
      const tree = headTree(root) ?? fail('not a git checkout')
      const open = r.stages.second_review.request
      // Starting again on the same code keeps the request, and with it an answer already on record
      // (a resume after a wait reviews nothing new). Changed code gets a new one; added tests do not.
      // A request from before the required angles were recorded is not kept: it could never be proven complete.
      const subject = subjectOf(root, r, tree)
      const keep = open && open.attempt === attempt && open.tree === tree && open.merge_base === subject.merge_base &&
        Array.isArray(open.angles) && open.angles.includes('standards')
      if (keep) moved.stages.second_review.request = open
      else {
        // The baseline a delta is taken from: the newest earlier request whose answers still cover it (A1's
        // check, whatever the verdicts: a review that sent a fix back is a review), on the same merge base,
        // whose commit has that tree and is in HEAD's history. A loop no-op, a partial or untranscribed
        // answer, a newer incomplete request, a retarget or a rewritten history leaves the full branch.
        const git = gitIn(root)
        const inHistory = c => { try { git('merge-base', '--is-ancestor', c, 'HEAD'); return true } catch { return false } }
        const treeOf = c => { try { return git('rev-parse', `${c}^{tree}`) } catch { return null } }
        const prior = subject.merge_base ? [...(r.review_requests ?? [])].reverse().find(q =>
          q.merge_base === subject.merge_base && q.commit && treeOf(q.commit) === q.tree && inHistory(q.commit) && !reviewCoverageProblem(root, r, q)) ?? null : null
        // The branch and delta stats, once for this request.
        const branch = subject.merge_base ? changedSince(root, subject.merge_base) : null
        const delta = prior ? changedSince(root, prior.commit) : null
        const scope = reviewScope({ prior, delta, branchLines: branch?.lines ?? 0, findings: r.findings ?? [] })
        // Which angles this diff can concern, and the model each has earned here: decided now, from the
        // changed files and the ledger, before an agent is spent on an answer the loop can already give.
        // The angles it must answer are written with it, in this locked update: standards and every enabled
        // repo angle with a prompt, those the loop answers itself included. Without a plan every one runs.
        let named = [{ name: 'standards', prompt: null }]
        let plan = null, planError = null
        try {
          const repo = readDevloops(root).angles.filter(a => a.prompt && a.enabled)
          named = [...named, ...repo.filter((a, i) => repo.findIndex(x => x.name === a.name) === i && a.name !== 'standards')]
          const files = (scope.scope === 'delta' ? delta : branch)?.files ?? null
          if (files) plan = anglePlan({ angles: named, files, entries: readLedger(root), rule: GRAPH.angles?.probation, scope: scope.scope, isTest: isTestFile })
          else planError = subject.merge_base ? 'the changed files could not be listed' : `the run's base "${subject.base}" does not resolve here`
        } catch (error) { planError = String(error.message ?? error).split('\n')[0] }
        const request = { id: `${runKey(r)}-r${attempt}-${randomUUID().slice(0, 8)}`, attempt, tree, commit: subject.commit, merge_base: subject.merge_base, at: new Date().toISOString(), scope,
          ...(delta?.files ? { delta_files: delta.files } : {}),
          angles: named.map(a => a.name), ...(plan ? { plan } : { plan_error: planError }) }
        moved.stages.second_review.request = request
        // Every request is kept, so a later one can find the newest covered one across back, reopen and replacement.
        moved.review_requests = [...(r.review_requests ?? []), request]
      }
    }
    if (verb === 'pass') Object.assign(moved.stages[stage], passStamp(root, stage, r))
    if (verb === 'back') {
      // Read what passed before the results are moved aside.
      const prior = verifyPrior(root, r)
      const dir = archiveAttempt(root, r, r.stages.verify.attempt ?? 1)
      if (prior) moved.verify_prior = { ...prior, dir }
    }
    return moved
  })
  if (held.length) {
    for (const d of held.filter(d => d.state === 'queued')) emit(root, { kind: 'steer', id: d.id, state: 'in_effect', text: `Steering ${d.id}, ${steerLabel(d)}: in effect` })
    const tag = held.map(d => `${d.id} ${steerLabel(d)}`).join(', ')
    fail(`${stage} does not start: the human steered the run (${tag}). Stop here: loop.mjs wait ${stage} human "paused from the board (${held.map(d => d.id).join(', ')})", ` +
      'then loop.mjs await-human in the background and end your turn. Resume on the board releases it and wakes you')
  }
  const now = next.stages[stage]
  record(root, 'transition', { verb, stage, attempt: before.attempt ?? 1, to: arg, outcome: 'accepted', reason, revision: next.revision,
    request: now.request?.id, tree: headTree(root), commit: headCommit(root), base: next.base ?? null,
    from_status: before.status, to_status: now.status, rounds: now.rounds, waiting_on: now.waiting_on })
  emit(root, { kind: 'stage', stage, verb, to: arg, text: reason })
  // The retro is the run's last word on itself: its ledger line carries the lessons.
  if (verb === 'pass' && stage === 'retro') { try { appendLedger(root, next) } catch (error) { console.error(`loop: the ledger line could not be written (${error.message}); the run is unaffected`) } }
  console.log(status(next, root, { verb, stage }))
  // The stage's own text, wherever this runs and after any compaction: the script knows where it lives.
  if (verb === 'start') console.log(`Read ${stageFile(stage)} before working on ${stage}: it holds this stage's instructions.`)
  // A run whose retro passed is over: archived now, so its guards never hold up the next piece of work.
  const ends = verb === 'pass' && stage === 'retro' || !current(next)
  if (ends) {
    withLock(root, () => { const now = load(root); if (runKey(now) === runKey(next)) archive(root, now, { ledger: stage !== 'retro' }) })
    console.log(`run ${next.story} ended; its record is kept in ${runDir(root, next)}`)
    return
  }
  if (verb === 'start' && stage === 'verify') {
    const { id, environment } = next.stages.verify.request
    console.log(`verify request: ${id}  (results.json must carry it as "request")`)
    console.log(`environment: ${environment.url}  (every result names it as "environment"; link to this code: ${environment.provenance})`)
    if (environment.provenance === 'unlinked') console.log('This environment is not tied to the code under review. The checks are not exact-code verification; say so in the report.')
    const { carried = [], plan } = next.stages.verify.request
    if (carried.length) console.log(`carried over from the last attempt: ${carried.join(', ')} (already in results.json; keep those rows)`)
    if (plan && (next.stages.verify.attempt ?? 1) > 1) console.log(`the browser checks: ${plan.rerun.join(', ') || 'nothing'}  (${plan.why})`)
  }
  if (verb === 'start' && stage === 'second_review') {
    const { id, commit, scope } = next.stages.second_review.request
    console.log(`review request: ${id}  for commit ${commit?.slice(0, 12)}  (record the answer with: loop.mjs review <reviewer> <file> --request ${id})`)
    if (scope?.scope === 'delta') console.log(`review scope: delta since ${scope.since.slice(0, 12)}; ${scope.confirm.length ? `confirm ${scope.confirm.join(', ')} are closed, ` : ''}review the change as new code and look for what it broke (${scope.why})`)
    else if (scope) console.log(`review scope: full, blind (${scope.why})`)
    try {
      const d = writeDiff(root, next, { since: scope?.scope === 'delta' ? scope.since : null, name: `diff-${id}` })
      console.log(`review diff: ${d.file}  (${d.stat}; give reviewers and angles this path, not the diff's text)`)
    } catch (error) { console.log(`the review diff could not be written (${String(error.message ?? error).split('\n')[0]}); start no reviewer yet. loop.mjs start second_review again keeps this request and writes it again`) }
    const { plan = [], plan_error: planError, angles = [] } = next.stages.second_review.request
    const skipped = plan.filter(a => !a.run)
    const loopAnswered = () => (load(root).reviews ?? []).some(v => v.request === id && v.reviewer === 'loop')
    // An angle the diff cannot concern is answered by the loop, on the record like any other answer, once per request.
    if (skipped.length && !loopAnswered()) {
      const file = join(runDir(root, next), `angles-not-applicable-${id}.json`)
      try {
        writeFileSync(file, JSON.stringify({ schema: REVIEW_SCHEMA, request: id, reviewer: 'loop', angles: skipped.map(a => ({ angle: a.name, status: 'no_op', note: a.why, findings: [] })) }, null, 2) + '\n')
        command(root, load(root), 'review', ['loop', file, '--request', id])
      } catch (error) { console.log(`the angles that do not apply could not be recorded (${error.message}); run them as usual`) }
    }
    const recorded = skipped.length && loopAnswered()
    if (plan.length) {
      console.log('angles for this review, decided from the changed files and the ledger:')
      for (const a of plan) console.log(`  ${a.name.padEnd(20)} ${a.run ? `run on story-loop:angle-${a.tier}` : recorded ? 'does not apply (recorded)' : 'does not apply, but its no-op is not on record: run it'}  — ${a.why}`)
    }
    if (planError) console.log(`the angle plan could not be built (${planError}); every configured angle runs on story-loop:angle-opus: ${angles.join(', ')}`)
    console.log(`this review needs the independent reviewer's answer (recorded under its own name) and these angles' (each as angle-<name>): ${angles.join(', ')}`)
    const brief = angleBrief(next, readSignoff(root, next), id, { files: next.stages.second_review.request.delta_files ?? null, scope: scope?.scope ?? 'full' })
    if (brief) {
      const file = join(runDir(root, next), `angle-brief-${id}.md`)
      writeFileSync(file, brief)
      console.log(`angle brief: ${file}  (give its path to every angle with its prompt and the review diff's path)`)
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)) } catch (error) { console.error(`loop: ${error.message}`); process.exit(1) }
}
