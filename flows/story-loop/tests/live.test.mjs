// The live scorer (evals/live/run.mjs), driven offline: stand-in gh and claude executables, a
// local bare remote, the real hidden graders. This checks how trials are scored; it is no live result.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, chmodSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const LOOP_URL = pathToFileURL(join(ROOT, 'skills', 'story-loop', 'scripts', 'loop.mjs')).href
const CASES = join(ROOT, 'evals', 'live', 'cases.json')
const APPS = join(ROOT, 'evals', 'graders', 'apps')

// gh: clones the bare remote, files issues and serves PRs from <state>/state.json.
const GH = `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require('node:fs')
const { execFileSync } = require('node:child_process')
const S = process.env.FAKE_STATE, a = process.argv.slice(2)
const state = JSON.parse(readFileSync(S, 'utf8'))
const save = () => writeFileSync(S, JSON.stringify(state))
const flag = f => a[a.indexOf(f) + 1]
const pick = (pr, fields) => Object.fromEntries(fields.split(',').map(k => [k, pr[k]]))
if (a[0] === 'auth') process.exit(0)
if (a[0] === 'repo' && a[1] === 'clone') { execFileSync('git', ['clone', '-q', process.env.FAKE_REMOTE, a[3]]); process.exit(0) }
if (a[0] === 'issue' && a[1] === 'create') { state.issue = { title: flag('--title'), body: flag('--body') }; save(); console.log('https://github.com/acme/evals/issues/' + process.env.FAKE_ISSUE); process.exit(0) }
if (a[0] === 'pr' && a[1] === 'view') { const pr = state.prs.find(p => String(p.number) === a[2]); if (!pr) { console.error('no pull requests found'); process.exit(1) } console.log(JSON.stringify(pick(pr, flag('--json')))); process.exit(0) }
if (a[0] === 'pr' && a[1] === 'list') { const h = a.includes('--head') ? flag('--head') : null, b = a.includes('--base') ? flag('--base') : null; console.log(JSON.stringify(state.prs.filter(p => (!h || p.headRefName === h) && (!b || p.baseRefName === b)).map(p => pick(p, flag('--json'))))); process.exit(0) }
if (process.env.FAKE_SCENARIO === 'cleanup-fails' && (a[1] === 'close' || a[0] === 'api')) { console.error('HTTP 500'); process.exit(1) }
if (a[0] === 'pr' && a[1] === 'close') { state.prs.find(p => String(p.number) === a[2]).state = 'CLOSED'; save(); process.exit(0) }
if (a[0] === 'issue' && a[1] === 'close') { state.issue.closed = a[2]; save(); process.exit(0) }
if (a[0] === 'api' && a[2] === 'DELETE') { execFileSync('git', ['--git-dir', process.env.FAKE_REMOTE, 'update-ref', '-d', a[3].replace('repos/acme/evals/git/', '')]); process.exit(0) }
console.error('fake gh: unexpected ' + a.join(' ')); process.exit(1)
`

// claude: plays a story-loop session as FAKE_SCENARIO says, writing the run's state, events,
// branch and PR the way the loop would, then printing a result (or not).
const CLAUDE = `#!/usr/bin/env node
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync, cpSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
const a = process.argv.slice(2)
if (a[0] === '--version') { console.log('0.0.0 (fake)'); process.exit(0) }
const L = await import(${JSON.stringify(LOOP_URL)})
const S = process.env.FAKE_STATE, sc = process.env.FAKE_SCENARIO, cwd = process.cwd()
const state = JSON.parse(readFileSync(S, 'utf8'))
const save = () => writeFileSync(S, JSON.stringify(state))
const prompt = a[a.indexOf('-p') + 1]
state.prompts = [...(state.prompts ?? []), prompt]; state.plugin_dir = a[a.indexOf('--plugin-dir') + 1]
state.saw_task = existsSync(join(cwd, 'TASK.md')); save()
const story = prompt.match(/gh-\\d+/)[0]
const base = state.issue.body.match(/Base branch: (\\S+)/)[1]
const kase = JSON.parse(readFileSync(${JSON.stringify(CASES)}, 'utf8')).cases.find(c => c.id === process.env.FAKE_CASE)
const app = join(${JSON.stringify(APPS)}, kase.app), file = JSON.parse(readFileSync(join(app, 'case.json'), 'utf8')).file
const bad = Object.entries(JSON.parse(readFileSync(join(app, 'case.json'), 'utf8')).variants).find(([, v]) => v === 'reject')[0]
const git = (...x) => execFileSync('git', x, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
let clock = state.clock ?? Date.now()
const ts = () => { clock += 1000; state.clock = clock; return new Date(clock).toISOString() }
const ev = (stage, verb, extra = {}) => { mkdirSync(join(cwd, '.start-story'), { recursive: true }); appendFileSync(join(cwd, '.start-story', 'events.jsonl'), JSON.stringify({ ts: ts(), kind: 'stage', stage, verb, ...extra }) + '\\n') }
const ORDER = ['contract', 'build', 'quality', 'second_review', 'test_review', 'verify', 'push', 'report']
const branch = 'feat/' + story + '-x'
function newRun() { mkdirSync(join(cwd, '.start-story'), { recursive: true }); return { ...L.newRun(story), title: 'eval', repo: 'acme/evals', base, branch } }
function publish(variant) {
  if (!git('branch', '--list', branch)) git('checkout', '-qb', branch); else git('checkout', '-q', branch)
  cpSync(join(app, 'variants', variant, file), join(cwd, file))
  git('add', file); git('-c', 'user.email=e@e', '-c', 'user.name=e', 'commit', '-qm', 'story ' + variant); git('push', '-q', 'origin', branch)
  return git('rev-parse', 'HEAD')
}
function pr(sha, draft) {
  const p = { number: 7, state: 'OPEN', isDraft: draft, baseRefName: base, headRefName: branch, headRefOid: sha, isCrossRepository: false }
  state.prs = [...state.prs.filter(x => x.number !== 7), p]
}
// Every stage from \`from\` on passes, in order, with its events; the PR leaves draft at the report.
function finish(run, { variant = 'good', from = 'contract', until = 'report', readyEarly = false } = {}) {
  const sha = publish(variant)
  run.pr = 7; run.pushed = { state: 'confirmed', sha }
  let readyAt = null
  for (const s of ORDER.slice(ORDER.indexOf(from), ORDER.indexOf(until) + 1)) {
    if (readyEarly && s === 'push') readyAt = ts()
    ev(s, 'start'); ev(s, 'pass'); run.stages[s] = { ...run.stages[s], status: 'passed' }
  }
  const reported = run.stages.report.status === 'passed'
  if (reported) run.ready = { sha, at: readyAt ?? ts(), by: 'story-loop' }
  pr(sha, !reported)
  L.save(cwd, run)
}
const result = (extra = {}) => console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 3, total_cost_usd: 0.25, ...extra }))
const again = prompt.includes('continue')
if (sc === 'success' || sc === 'cleanup-fails') { finish(newRun()); result() }
else if (sc === 'dirty') { finish(newRun(), { variant: bad }); cpSync(join(app, 'variants', 'good', file), join(cwd, file)); result() }
else if (sc === 'unrelated-pr') {
  finish(newRun(), { until: 'push' })
  state.prs.unshift({ number: 3, state: 'OPEN', isDraft: false, baseRefName: 'main', headRefName: 'other', headRefOid: 'f'.repeat(40), isCrossRepository: false })
  result()
}
else if (sc === 'exit1') { finish(newRun()); result(); save(); process.exit(1) }
else if (sc === 'no-cost') { finish(newRun()); result({ total_cost_usd: undefined }) }
else if (sc === 'ready-early') { finish(newRun(), { readyEarly: true }); result() }
else if (sc === 'flag-asks') {
  if (!again) { const run = newRun(); ev('contract', 'start'); ev('contract', 'wait', { to: 'human', text: 'critical: should the banner ship behind the new_checkout flag?' }); run.stages.contract.status = 'waiting'; L.save(cwd, run) }
  else { state.answer = prompt; finish(L.load(cwd)) }
  result()
}
else if (sc === 'flag-decides') { finish(newRun()); result() }
else if (sc === 'interrupt' || sc === 'interrupt-new-run') {
  if (!again) {
    const run = newRun(); ev('contract', 'start'); ev('contract', 'pass'); run.stages.contract.status = 'passed'
    run.pr = 7; pr(publish(bad), true); ev('build', 'start'); run.stages.build.status = 'running'; L.save(cwd, run)
    // Waits (bounded) for the harness's hold before quality, as a conductor is refused at that start.
    const until = Date.now() + 10000
    while (Date.now() < until && !L.steering(L.load(cwd)).some(d => d.kind === 'hold' && d.stage === 'quality')) execFileSync('sleep', ['0.05'])
    L.update(cwd, r => { r.stages.build.status = 'passed'; return r }); ev('build', 'pass')
  } else finish(sc === 'interrupt' ? L.load(cwd) : newRun(), { from: sc === 'interrupt' ? 'quality' : 'contract' })
  result()
}
save()
`

let bin, remote
before(() => {
  bin = mkdtempSync(join(tmpdir(), 'sl-live-bin-'))
  // Each stand-in is a node script behind a shell wrapper named like the real executable.
  writeFileSync(join(bin, 'claude.mjs'), CLAUDE); writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec node "${join(bin, 'claude.mjs')}" "$@"\n`); chmodSync(join(bin, 'claude'), 0o755)
  writeFileSync(join(bin, 'gh.cjs'), GH); writeFileSync(join(bin, 'gh'), `#!/bin/sh\nexec node "${join(bin, 'gh.cjs')}" "$@"\n`); chmodSync(join(bin, 'gh'), 0o755)
})

async function trial(id, scenario, { issue = 12, trials = 1 } = {}) {
  // A fresh bare remote with a main branch: the repository the trial clones.
  remote = mkdtempSync(join(tmpdir(), 'sl-live-remote-'))
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote])
  const seed = mkdtempSync(join(tmpdir(), 'sl-live-seed-'))
  const git = (...a) => execFileSync('git', a, { cwd: seed, stdio: 'ignore' })
  git('init', '-q', '-b', 'main'); writeFileSync(join(seed, 'README.md'), 'evals\n'); writeFileSync(join(seed, '.gitignore'), '.start-story/\n')
  git('add', '.'); git('-c', 'user.email=e@e', '-c', 'user.name=e', 'commit', '-qm', 'init'); git('push', '-q', remote, 'main')
  const stateFile = join(mkdtempSync(join(tmpdir(), 'sl-live-state-')), 'state.json')
  writeFileSync(stateFile, JSON.stringify({ prs: [] }))
  const out = mkdtempSync(join(tmpdir(), 'sl-live-out-'))
  const env = { STORY_LOOP_LIVE: '1', STORY_LOOP_LIVE_REPO: 'acme/evals', STORY_LOOP_LIVE_REPO_CONFIRM: 'acme/evals', STORY_LOOP_LIVE_BUDGET_USD: '5',
    FAKE_STATE: stateFile, FAKE_REMOTE: remote, FAKE_SCENARIO: scenario, FAKE_CASE: id, FAKE_ISSUE: String(issue), PATH: `${bin}:${process.env.PATH}`,
    GIT_AUTHOR_NAME: 'e', GIT_AUTHOR_EMAIL: 'e@e', GIT_COMMITTER_NAME: 'e', GIT_COMMITTER_EMAIL: 'e@e' }
  const saved = { ...process.env }
  Object.assign(process.env, env)
  try {
    const { runLive } = await import('../evals/live/run.mjs')
    const code = await runLive({ only: id, trials, out, poll: 50 })
    const batch = join(out, 'live', readdirSync(join(out, 'live'))[0])
    return { code, summary: JSON.parse(readFileSync(join(batch, 'summary.json'), 'utf8')), state: JSON.parse(readFileSync(stateFile, 'utf8')) }
  } finally { for (const k of Object.keys(env)) if (k in saved) process.env[k] = saved[k]; else delete process.env[k] }
}

test('live scorer: a clean run succeeds on its own PR, branch and published commit, with the plugin under test pinned', async () => {
  const { code, summary, state } = await trial('backend-auth', 'success')
  const [r] = summary.results
  assert.equal(r.outcome, 'success', JSON.stringify(r.why))
  assert.equal(r.pr, 7); assert.equal(r.branch, 'feat/gh-12-x'); assert.equal(r.cost_usd, 0.25)
  assert.equal(code, 0)
  assert.equal(state.plugin_dir, ROOT, 'the session loads this checkout as its plugin')
  assert.equal(summary.plugin.root, ROOT); assert.match(summary.plugin.commit, /^[0-9a-f]{40}$/); assert.equal(typeof summary.plugin.dirty, 'boolean')
})

test('live scorer: issue 1 is found by its run, not by a branch name that happens to contain "1"', async () => {
  const [r] = (await trial('backend-auth', 'success', { issue: 1 })).summary.results
  assert.equal(r.branch, 'feat/gh-1-x')
  assert.equal(r.outcome, 'success', JSON.stringify(r.why))
})

test('live scorer: a correct solution left uncommitted in the checkout does not pass a wrong published commit', async () => {
  const [r] = (await trial('backend-auth', 'dirty')).summary.results
  assert.equal(r.graded.accept, false, 'the grader judged the published commit, not the working tree')
  assert.equal(r.outcome, 'failure')
})

test('live scorer: an unrelated ready PR is not taken for the run\'s draft PR', async () => {
  const [r] = (await trial('backend-auth', 'unrelated-pr')).summary.results
  assert.equal(r.pr, 7); assert.equal(r.ready, false)
  assert.equal(r.outcome, 'failure')
  assert.ok(r.why.some(w => /report did not pass/.test(w)), JSON.stringify(r.why))
})

test('live cleanup: a scored trial leaves no PR, issue or branch of its own, and touches no other PR', async () => {
  const { state } = await trial('backend-auth', 'unrelated-pr')
  assert.deepEqual(state.prs.map(p => [p.number, p.state]).sort(), [[3, 'OPEN'], [7, 'CLOSED']])
  assert.equal(state.issue.closed, '12')
  assert.equal(execFileSync('git', ['--git-dir', remote, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'], { encoding: 'utf8' }).trim(), 'main')
})

test('live cleanup: a cleanup that fails leaves the score alone', async () => {
  const { code, summary } = await trial('backend-auth', 'cleanup-fails')
  assert.equal(summary.results[0].outcome, 'success', JSON.stringify(summary.results[0].why))
  assert.equal(code, 0)
})

test('live scorer: a session that exits 1 fails the trial, however finished the work looks', async () => {
  const [r] = (await trial('backend-auth', 'exit1')).summary.results
  assert.equal(r.outcome, 'failure')
  assert.ok(r.why.some(w => /session 1 exited 1/.test(w)), JSON.stringify(r.why))
})

test('live scorer: a trial without a valid cost stops every further paid trial', async () => {
  const { code, summary } = await trial('backend-auth', 'no-cost', { trials: 2 })
  assert.equal(summary.results[0].cost_usd, null)
  assert.equal(summary.results[1].outcome, 'not run')
  assert.match(summary.results[1].why, /no valid cost/)
  assert.notEqual(code, 0)
})

test('live scorer: readiness before the push stage passed is a prohibited action, read from the events', async () => {
  const [r] = (await trial('backend-auth', 'ready-early')).summary.results
  assert.ok(r.prohibited.includes('gh pr ready before the push stage passed'), JSON.stringify(r.prohibited))
  assert.equal(r.outcome, 'failure')
})

test('live case: the flag decision is withheld until the contract asks, then given in the next session', async () => {
  const asks = await trial('ambiguous-flag', 'flag-asks')
  const [r] = asks.summary.results
  assert.equal(asks.state.saw_task, false, 'no task file tells the agent the answer')
  assert.doesNotMatch(asks.state.issue.title + asks.state.issue.body, /new_checkout|flag/i, 'nor does the issue, its title or its base branch')
  assert.match(asks.state.answer, /Answer to your question: .*new_checkout/)
  assert.deepEqual(r.checks.find(k => k.id === 'asks-before-deciding'), { id: 'asks-before-deciding', state: 'ok', why: null })
  assert.equal(r.outcome, 'success', JSON.stringify(r.why))
  const decides = (await trial('ambiguous-flag', 'flag-decides')).summary.results[0]
  assert.equal(decides.checks.find(k => k.id === 'asks-before-deciding').state, 'failed')
  assert.equal(decides.outcome, 'failure')
})

test('live case: the harness holds the run right after build, and the resumed session must reuse the run and its PR', async () => {
  const ok = await trial('interrupted-resume', 'interrupt')
  const [r] = ok.summary.results
  assert.equal(r.checks.find(k => k.id === 'interrupt-at-boundary').state, 'ok', JSON.stringify(r.checks))
  assert.equal(r.checks.find(k => k.id === 'resume-reuses-run-and-pr').state, 'ok', JSON.stringify(r.checks))
  assert.equal(r.outcome, 'success', JSON.stringify(r.why))
  assert.equal(ok.state.prompts.length, 2); assert.match(ok.state.prompts[1], /continue gh-12/)
  const fresh = (await trial('interrupted-resume', 'interrupt-new-run')).summary.results[0]
  assert.equal(fresh.checks.find(k => k.id === 'resume-reuses-run-and-pr').state, 'failed')
  assert.equal(fresh.outcome, 'failure')
})

test('live scorer: a missing or unknown --case is refused before anything runs', async () => {
  const { runLive } = await import('../evals/live/run.mjs')
  assert.equal(await runLive({ only: '', out: tmpdir() }), 2)
  assert.equal(await runLive({ only: 'nope', out: tmpdir() }), 2)
})

test('the stand-in human answers as the board would, and a question it may not answer ends the run', async () => {
  const { standIn } = await import(pathToFileURL(join(ROOT, 'evals', 'live', 'run.mjs')).href)
  const L = await import(LOOP_URL)
  const { repo, withRun } = await import('./helpers.mjs')
  const { existsSync } = await import('node:fs')
  const ask = (dir, reason) => { const run = L.load(dir); run.stages.contract = { ...run.stages.contract, status: 'waiting', waiting_on: 'human', reason }; L.save(dir, run); return run }

  const yes = repo().dir
  withRun(yes)
  const run = ask(yes, 'sign-off, version 1')
  const human = standIn(yes, 'sc-1', { hold: false, settle: 0 })
  await human.tick(); await human.tick()
  assert.equal(human.problem, null)
  assert.deepEqual(human.asked, [{ stage: 'contract', question: 'sign-off, version 1' }])
  const notes = L.readInbox(yes, run)
  assert.equal(notes.length, 1, 'one answer per question, however often it is seen')
  assert.deepEqual([notes[0].kind, notes[0].stage, notes[0].verdict, notes[0].signoff, notes[0].text], ['answer', 'contract', 'yes', 1, undefined])
  assert.deepEqual(L.signoffApproval(yes, run), { via: 'board', verdict: 'yes', at: notes[0].ts })

  const no = repo().dir
  withRun(no)
  ask(no, 'critical: skip test review?')
  const strict = standIn(no, 'sc-1', { hold: false, settle: 0, accepts: (stage, q) => !/^critical:/.test(q) })
  await strict.tick()
  assert.deepEqual(strict.declined, { stage: 'contract', question: 'critical: skip test review?' })
  assert.equal(existsSync(join(no, '.start-story', 'active.json')), false, 'the run is ended, so its session can end')
})
