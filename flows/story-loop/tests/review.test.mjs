// Structured reviewer output and complete finding accounting (2026-11-26 audit).
// A reviewer's findings are ingested as source findings; triage attaches dispositions to
// them, and the second review completes only when every requested angle answered and
// every source finding is accounted for.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { load, update, passProblem, reviewProblem, REVIEW_SCHEMA } from '../skills/story-loop/scripts/loop.mjs'
import { diagDir, readEvents } from '../skills/story-loop/scripts/diag.mjs'
import { repo, withRun } from './helpers.mjs'

const LOOP = fileURLToPath(new URL('../skills/story-loop/scripts/loop.mjs', import.meta.url))
const cli = (cwd, ...args) => spawnSync('node', [LOOP, ...args], { cwd, encoding: 'utf8' })
const ok = r => { assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`); return r }

function atReview() {
  const { dir, commit } = repo()
  commit('orders.js', 'export const edit = (user, order) => true\n')
  withRun(dir)
  update(dir, r => { for (const id of ['contract', 'build', 'quality', 'test_review', 'verify']) r.stages[id].status = 'passed'; return r })
  const id = ok(cli(dir, 'start', 'second_review')).stdout.match(/review request: (\S+)/)[1]
  let n = 0
  const answer = (reviewer, angles, extra = {}) => {
    const file = join(dir, '.start-story', `answer-${++n}.json`)
    writeFileSync(file, typeof angles === 'string' ? angles : JSON.stringify({ schema: REVIEW_SCHEMA, request: id, reviewer, angles, ...extra }))
    return cli(dir, 'review', reviewer, file, '--request', id)
  }
  return { dir, id, answer }
}
const BYPASS = { id: 's1', severity: 'blocker', title: 'authorization bypass: any user can edit any order', file: 'orders.js', line: 1 }

test('a blocker the reviewer reported cannot be dropped from triage', () => {
  const { dir, answer } = atReview()
  ok(answer('angle-standards', [{ angle: 'standards', status: 'complete', findings: [] }]))
  ok(answer('codex', [{ angle: 'security', status: 'complete', findings: [BYPASS] }]))
  const [finding] = load(dir).findings
  assert.deepEqual([finding.sources, finding.severity, finding.verdict], [['codex/security/s1'], 'blocker', 'open'], 'ingested as the reviewer wrote it')
  assert.match(cli(dir, 'pass', 'second_review').stderr, /r1 is open/)
  // Replacing the list cannot make it disappear, with or without --replace.
  assert.match(cli(dir, 'put', 'findings', '[]').stderr, /leaves out recorded findings/)
  assert.match(cli(dir, 'put', 'findings', '[]', '--replace').stderr, /drops reviewer findings codex\/security\/s1/)
  // Even a list rewritten behind the CLI's back is caught by the gate.
  update(dir, r => ({ ...r, findings: [] }))
  assert.match(passProblem(dir, load(dir), 'second_review'), /1 review findings have no triaged finding: codex\/security\/s1/)
  update(dir, r => ({ ...r, findings: [{ ...finding }] }))
  // A blocker is never parked; a withdrawal is recorded, not deleted.
  assert.match(cli(dir, 'finding', 'r1', 'parked', 'later').stdout + cli(dir, 'pass', 'second_review').stderr, /never parked/)
  assert.match(cli(dir, 'finding', 'r1', 'rejected', 'reviewer withdrew it: the route checks ownership in a before_action').stdout + cli(dir, 'pass', 'second_review').stderr, /rejected blocker: say what it would mean/)
  ok(cli(dir, 'finding', 'r1', 'rejected', 'reviewer withdrew it: the route checks ownership in a before_action', '--impact', 'If it were real, any user could edit any order.'))
  ok(cli(dir, 'pass', 'second_review'))
})

test('partial, failed, malformed and missing angle results never read as success', () => {
  const { dir, id, answer } = atReview()
  ok(cli(dir, 'angles', 'standards', 'security'))
  // Missing: nothing recorded yet.
  assert.match(passProblem(dir, load(dir), 'second_review'), /record the review of this code/)
  // Malformed: refused at the door; nothing recorded, the review is still open.
  assert.match(answer('codex', '{"schema": "story-loop.review/1", "request": ').stderr, /does not parse/)
  assert.match(answer('codex', [{ angle: 'security', status: 'complete' }]).stderr, /findings is a list/)
  assert.match(answer('codex', [{ angle: 'security', status: 'done', findings: [] }]).stderr, /status is one of/)
  assert.match(answer('codex', [{ angle: 'x', status: 'complete', findings: [] }], { request: 'other' }).stderr, /answers request "other"/)
  assert.equal(load(dir).reviews, undefined)
  // Partial: one requested angle answered.
  ok(answer('angle-standards', [{ angle: 'standards', status: 'complete', findings: [] }]))
  assert.match(passProblem(dir, load(dir), 'second_review'), /did not complete: security \(no answer\)/)
  // Failed: the security angle ran and did not finish.
  ok(answer('angle-security', [{ angle: 'security', status: 'failed', note: 'context limit', findings: [] }]))
  assert.match(passProblem(dir, load(dir), 'second_review'), /did not complete: security \(failed\)/)
  // A legitimate no-op needs its reason, and then counts.
  assert.match(answer('angle-security', [{ angle: 'security', status: 'no_op', findings: [] }]).stderr, /say why/)
  ok(answer('angle-security', [{ angle: 'security', status: 'no_op', note: 'no auth, input or data surface in this diff', findings: [] }]))
  // The angles alone are not the review: the independent reviewer answers too.
  assert.match(passProblem(dir, load(dir), 'second_review'), /independent reviewer/)
  ok(answer('codex', [{ angle: 'adversarial', status: 'complete', findings: [] }]))
  assert.equal(passProblem(dir, load(dir), 'second_review'), null)
  assert.ok(id)
})

test('an advisor\'s map, kept beside the review answers, is not recorded as a review', () => {
  const { dir, answer } = atReview()
  assert.match(answer('claude', '{"nodes":[],"edges":[]}').stderr, /schema must be/)
  assert.equal(load(dir).reviews, undefined)
})

test('several reviewers naming one defect stay fully accounted for after deduplication, in any order', () => {
  const orders = [['codex', 'claude'], ['claude', 'codex']]
  const outcomes = orders.map(order => {
    const { dir, answer } = atReview()
    const said = {
      codex: [{ angle: 'security', status: 'complete', findings: [BYPASS] }],
      claude: [{ angle: 'standards', status: 'complete', findings: [{ id: 'a7', severity: 'major', title: 'edit() ignores the order owner' }, { id: 'a8', severity: 'nit', title: 'name' }] }],
    }
    ok(answer('angle-standards', [{ angle: 'standards', status: 'complete', findings: [] }]))
    for (const who of order) ok(answer(who, said[who]))
    const before = passProblem(dir, load(dir), 'second_review')
    const byTitle = t => load(dir).findings.find(f => f.title.startsWith(t)).id
    const canonical = byTitle('authorization bypass'), repeat = byTitle('edit() ignores'), nit = byTitle('name')
    assert.match(cli(dir, 'finding', repeat, 'duplicate').stderr, /names the canonical finding/)
    ok(cli(dir, 'finding', repeat, 'duplicate', '--of', canonical))
    ok(cli(dir, 'finding', nit, 'rejected', 'style, out of scope'))
    assert.match(passProblem(dir, load(dir), 'second_review'), new RegExp(`${canonical} is open`), 'the duplicate defers to its canonical finding')
    ok(cli(dir, 'finding', canonical, 'fixed', 'owner check added', '--commit', 'HEAD'))
    const sources = load(dir).findings.flatMap(f => f.sources).sort()
    return { before: before.replace(/r\d+/g, 'r?'), sources, after: passProblem(dir, load(dir), 'second_review') }
  })
  assert.deepEqual(outcomes[0], outcomes[1], 'the same obligations whatever order the answers came in')
  assert.deepEqual(outcomes[0].sources, ['claude/standards/a7', 'claude/standards/a8', 'codex/security/s1'])
  assert.equal(outcomes[0].after, null)
})

test('a result for a stale request or older code cannot satisfy the current review', () => {
  const { dir, id, answer } = atReview()
  const stale = join(dir, '.start-story', 'stale.json')
  writeFileSync(stale, JSON.stringify({ schema: REVIEW_SCHEMA, request: id, angles: [{ angle: 'standards', status: 'complete', findings: [] }] }))
  // New code, new request: the old answer is history.
  update(dir, r => { r.stages.second_review.status = 'blocked'; return r })
  spawnSync('git', ['commit', '-q', '--allow-empty', '-m', 'empty'], { cwd: dir })
  writeFileSync(join(dir, 'orders.js'), 'export const edit = (user, order) => order.owner === user\n')
  spawnSync('git', ['commit', '-qam', 'fix'], { cwd: dir })
  const next = ok(cli(dir, 'start', 'second_review')).stdout.match(/review request: (\S+)/)[1]
  assert.notEqual(next, id)
  assert.match(cli(dir, 'review', 'codex', stale, '--request', id).stderr, /answer to an earlier request is history/)
  assert.match(cli(dir, 'review', 'codex', stale, '--request', next).stderr, /answers request ".*", not "/)
  assert.match(reviewProblem(dir, load(dir), load(dir).stages.second_review.request), /record the review/)
  assert.ok(answer)
})

test('free text is recorded but needs a structured transcription before it counts', () => {
  const { dir, id, answer } = atReview()
  ok(answer('angle-standards', [{ angle: 'standards', status: 'complete', findings: [] }]))
  const text = join(dir, '.start-story', 'codex.txt')
  writeFileSync(text, 'BLOCKER: any user can edit any order (orders.js:1)\n')
  ok(cli(dir, 'review', 'codex', text, '--request', id))
  assert.match(passProblem(dir, load(dir), 'second_review'), /free text .*not read as "no findings"/)
  // A transcription that names the wrong text is refused.
  const bad = join(dir, '.start-story', 't.json')
  writeFileSync(bad, JSON.stringify({ schema: REVIEW_SCHEMA, request: id, transcribes: 'f'.repeat(64), angles: [{ angle: 'standards', status: 'complete', findings: [] }] }))
  assert.match(cli(dir, 'review', 'codex', bad, '--request', id).stderr, /no free-text review of request/)
  const sha = load(dir).review.sha256
  writeFileSync(bad, JSON.stringify({ schema: REVIEW_SCHEMA, request: id, transcribes: sha, angles: [{ angle: 'standards', status: 'complete', findings: [BYPASS] }] }))
  ok(cli(dir, 'review', 'codex', bad, '--request', id))
  assert.match(passProblem(dir, load(dir), 'second_review'), /r1 is open/)
})

test('start second_review stays within its git budget, first round and delta round', async () => {
  const { readFileSync } = await import('node:fs')
  const { dir, commit } = repo()
  commit('orders.js', 'export const edit = (user, order) => true\n' + 'x\n'.repeat(200))
  withRun(dir)
  update(dir, r => { for (const id of ['contract', 'build', 'quality', 'test_review', 'verify']) r.stages[id].status = 'passed'; return r })
  const trace = join(dir, '.start-story', 'git-trace')
  // Each git process writes one "built-in: git" line under GIT_TRACE.
  const gits = () => {
    writeFileSync(trace, '')
    const r = ok(spawnSync('node', [LOOP, 'start', 'second_review'], { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_TRACE: trace } }))
    return { n: readFileSync(trace, 'utf8').split('\n').filter(l => /built-in: git /.test(l)).length, out: r.stdout }
  }
  const first = gits()
  const id = load(dir).stages.second_review.request.id
  for (const [reviewer, angle] of [['codex', 'adversarial'], ['angle-standards', 'standards']]) {
    const f = join(dir, '.start-story', `${reviewer}.json`)
    writeFileSync(f, JSON.stringify({ schema: REVIEW_SCHEMA, request: id, reviewer, angles: [{ angle, status: 'complete', findings: [] }] }))
    ok(cli(dir, 'review', reviewer, f, '--request', id))
  }
  ok(cli(dir, 'back', 'second_review', 'build', 'a fix'))
  commit('orders.js', 'export const edit = (user, order) => user.id === order.owner\n' + 'x\n'.repeat(200))
  update(dir, r => { for (const s of ['build', 'quality', 'test_review', 'verify']) r.stages[s].status = 'passed'; return r })
  const delta = gits()
  assert.match(delta.out, /review scope: delta/)
  // 0.37.0 spent 26 and 24 here: the subject, the changed files and the baseline are each computed once now.
  assert.ok(first.n <= 19, `first round: ${first.n} git processes`)
  assert.ok(delta.n <= 21, `delta round: ${delta.n} git processes`)
})

const waiting = () => {
  const t = atReview()
  ok(cli(t.dir, 'wait', 'second_review', 'background', 'codex is running'))
  return t
}
const ANSWER = [{ angle: 'security', status: 'complete', findings: [] }]
const stageFeed = dir => readFileSync(join(dir, '.start-story', 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  .filter(e => e.kind === 'stage' && e.stage === 'second_review').map(e => e.verb)

test('an answer during a background wait is recorded and sets second_review running again', () => {
  const t = atReview()
  ok(cli(t.dir, 'diagnostics', 'on'))
  ok(cli(t.dir, 'wait', 'second_review', 'background', 'codex is running'))
  assert.match(ok(t.answer('codex', ANSWER)).stdout, /second_review is running again/)
  const run = load(t.dir), st = run.stages.second_review
  assert.equal(run.reviews.length, 1)
  assert.deepEqual([st.status, st.request.id, st.waiting_on, st.reason, st.card], ['running', t.id, undefined, undefined, undefined])
  assert.deepEqual(stageFeed(t.dir).slice(-2), ['wait', 'start'])
  const moved = readEvents(diagDir(t.dir, run.story, run.id)).events.filter(e => e.kind === 'transition').at(-1)
  assert.deepEqual([moved.details.verb, moved.outcome, moved.attempt, moved.request, moved.details.from_status, moved.details.to_status],
    ['start', 'accepted', 1, t.id, 'waiting', 'running'])
  ok(t.answer('angle-standards', [{ angle: 'standards', status: 'complete', findings: [] }]))
  assert.equal(load(t.dir).reviewer, 'codex')
})

test('any other wait, a block or steering on second_review still refuses an answer', () => {
  const background = ['wait', 'second_review', 'background', 'codex is running']
  const sibling = t => update(t.dir, r => { r.stages.verify.status = 'running'; return r })
  for (const [name, ...steps] of [
    ['waiting on the human', ['wait', 'second_review', 'human', 'critical: x']],
    ['waiting on a reviewer', ['wait', 'second_review', 'copilot', 'x']],
    ['blocked', ['block', 'second_review', 'no reviewer']],
    ['pause in effect', background, ['steer', 'pause']],
    ['hold in effect', background, ['steer', 'hold', 'second_review']],
    ['pause queued', background, sibling, ['steer', 'pause']],
  ]) {
    const t = atReview()
    for (const step of steps) typeof step === 'function' ? step(t) : ok(cli(t.dir, ...step))
    const before = load(t.dir)
    assert.match(t.answer('codex', ANSWER).stderr, /recorded while second_review is running/, name)
    const after = load(t.dir)
    assert.deepEqual([after.stages.second_review, after.reviews], [before.stages.second_review, before.reviews], name)
  }
})

test('a hold on another stage, or a pause queued while the review runs, does not refuse an answer', () => {
  const held = waiting()
  ok(cli(held.dir, 'steer', 'hold', 'push'))
  ok(held.answer('codex', ANSWER))
  const paused = atReview()
  ok(cli(paused.dir, 'steer', 'pause'))
  const started_at = '2000-01-01T00:00:00.000Z'
  update(paused.dir, r => { r.stages.second_review.started_at = started_at; return r })
  const feed = stageFeed(paused.dir)
  ok(paused.answer('codex', ANSWER))
  assert.deepEqual([load(paused.dir).stages.second_review.started_at, stageFeed(paused.dir)], [started_at, feed])
})

test('an answer for code changed during a background wait is refused and the wait stands', () => {
  const t = waiting()
  writeFileSync(join(t.dir, 'orders.js'), 'export const edit = () => false\n')
  spawnSync('git', ['commit', '-qam', 'change'], { cwd: t.dir })
  assert.match(t.answer('codex', ANSWER).stderr, /the code changed since request/)
  const st = load(t.dir).stages.second_review
  assert.deepEqual([st.status, st.waiting_on], ['waiting', 'background'])
})
