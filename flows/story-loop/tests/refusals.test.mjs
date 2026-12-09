// The loop.mjs refusals run sc-159631 paid for (31 in one run): a refusal that does not say
// what to do next costs another round, and one that names one problem of five costs five.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { load, update, passProblem, findingsProblem, mapProblem, walkthroughProblem, signoffProblem, REVIEW_SCHEMA } from '../skills/story-loop/scripts/loop.mjs'
import { repo, withRun } from './helpers.mjs'

const LOOP = fileURLToPath(new URL('../skills/story-loop/scripts/loop.mjs', import.meta.url))
const cli = (cwd, ...args) => spawnSync('node', [LOOP, ...args], { cwd, encoding: 'utf8' })
const ok = r => { assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`); return r }

function atReview() {
  const { dir } = repo()
  writeFileSync(join(dir, 'orders.js'), 'export const edit = (user, order) => true\n')
  spawnSync('git', ['add', '.'], { cwd: dir }); spawnSync('git', ['commit', '-qm', 'orders'], { cwd: dir })
  withRun(dir)
  update(dir, r => { for (const id of ['contract', 'build', 'quality', 'test_review', 'verify']) r.stages[id].status = 'passed'; return r })
  const ctx = { dir, id: ok(cli(dir, 'start', 'second_review')).stdout.match(/review request: (\S+)/)[1], n: 0 }
  ctx.answer = (reviewer, angles) => {
    const file = join(dir, '.start-story', `answer-${++ctx.n}.json`)
    writeFileSync(file, JSON.stringify({ schema: REVIEW_SCHEMA, request: ctx.id, reviewer, angles }))
    return cli(dir, 'review', reviewer, file, '--request', ctx.id)
  }
  // New code, new request, as after a round back to build.
  ctx.nextRound = () => {
    update(dir, r => { r.stages.second_review.status = 'blocked'; return r })
    writeFileSync(join(dir, 'orders.js'), `export const edit = (user, order) => order.owner === user // ${ctx.n}\n`)
    spawnSync('git', ['commit', '-qam', 'fix'], { cwd: dir })
    ctx.id = ok(cli(dir, 'start', 'second_review')).stdout.match(/review request: (\S+)/)[1]
  }
  return ctx
}
const f = (id, title, severity = 'major') => ({ id, severity, title })

test('a reviewer id reused in a later round is a new finding, never merged into the earlier one', () => {
  const r = atReview()
  ok(r.answer('codex', [{ angle: 'standards', status: 'complete', findings: [f('st1', 'round one: missing owner check')] }]))
  ok(cli(r.dir, 'finding', 'r1', 'rejected', 'the before_action checks the owner'))
  const first = r.id
  r.nextRound()
  const out = ok(r.answer('codex', [{ angle: 'standards', status: 'complete', findings: [f('st1', 'round two: a different defect')] }])).stdout
  const findings = load(r.dir).findings
  assert.equal(findings.length, 2, 'the round-two finding is added, not folded into r1')
  assert.deepEqual([findings[1].title, findings[1].verdict], ['round two: a different defect', 'open'])
  assert.notDeepEqual(findings[1].sources, findings[0].sources)
  assert.match(out, /r2 ← codex\/standards\/st1/, 'the import says which loop id each reviewer id became')
  assert.match(passProblem(r.dir, load(r.dir), 'second_review'), /r2 is open/)
  assert.ok(first !== r.id)
})

test('a second answer to the same request that reuses a reviewer id is refused, not merged', () => {
  const r = atReview()
  ok(r.answer('codex', [{ angle: 'standards', status: 'complete', findings: [f('st1', 'one')] }]))
  const again = r.answer('codex', [{ angle: 'standards', status: 'complete', findings: [f('st1', 'another defect')] }])
  assert.equal(again.status, 1)
  assert.match(again.stderr, /codex\/standards\/st1 is already recorded for request/)
  assert.equal(load(r.dir).findings.length, 1)
})

test('finding accepts the reviewer\'s own id when it names one finding of the current review', () => {
  const r = atReview()
  ok(r.answer('codex', [{ angle: 'standards', status: 'complete', findings: [f('st1', 'a'), f('st2', 'b')] }]))
  const out = ok(cli(r.dir, 'finding', 'st1', 'rejected', 'not a defect')).stdout
  assert.match(out, /st1 is r1/)
  ok(cli(r.dir, 'finding', 'codex/standards/st2', 'parked', 'later'))
  assert.deepEqual(load(r.dir).findings.map(x => x.verdict), ['rejected', 'parked'])
  // In a later round the same reviewer id means the current review's finding.
  r.nextRound()
  ok(r.answer('codex', [{ angle: 'standards', status: 'complete', findings: [f('st1', 'c')] }]))
  assert.match(ok(cli(r.dir, 'finding', 'st1', 'rejected', 'again not a defect')).stdout, /st1 is r3/)
  assert.equal(load(r.dir).findings[0].note, 'not a defect', 'round one\'s finding is untouched')
})

test('a reviewer id that names two findings is refused with both', () => {
  const r = atReview()
  ok(r.answer('codex', [{ angle: 'standards', status: 'complete', findings: [f('s1', 'a')] }]))
  ok(r.answer('claude', [{ angle: 'security', status: 'complete', findings: [f('s1', 'b')] }]))
  const run = cli(r.dir, 'finding', 's1', 'rejected', 'x')
  assert.equal(run.status, 1)
  assert.match(run.stderr, /s1 names 2 findings: r1 \(codex\/standards\/s1\), r2 \(claude\/security\/s1\)/)
})

test('triaging before the answer is recorded says to record it first', () => {
  const r = atReview()
  const run = cli(r.dir, 'finding', 'st1', 'rejected', 'x')
  assert.equal(run.status, 1)
  assert.match(run.stderr, /no finding "st1".*loop\.mjs review <reviewer> <file> --request/)
})

test('an unknown verb names the nearest one', () => {
  const { dir } = repo()
  withRun(dir)
  assert.match(cli(dir, 'findings', 'r1').stderr, /unknown verb "findings"; did you mean "finding"\?/)
})

test('starting a parallel stage that already passed says to reopen it', () => {
  const { dir } = repo()
  withRun(dir)
  update(dir, r => {
    for (const id of ['contract', 'build', 'quality', 'verify', 'second_review']) r.stages[id].status = 'passed'
    r.stages.test_review.status = 'running'
    return r
  })
  const run = cli(dir, 'start', 'second_review')
  assert.equal(run.status, 1)
  assert.match(run.stderr, /"second_review" already passed.*loop\.mjs reopen second_review "<why>"/)
})

// ---- every problem at once ---------------------------------------------------------
const MAP = () => ({
  lead: 'a feature', layers: ['Client', 'Domain'],
  nodes: [{ id: 'a', name: 'A', kind: 'Controller', layer: 0, state: 'new', what: 'does a', why: 'here' },
    { id: 'b', name: 'B', kind: 'Table', layer: 1, state: 'new', what: 'does b', why: 'there' }],
  edges: [{ id: 'e', from: 'a', to: 'b', label: 'POST /x', state: 'new' }],
  flows: [{ title: 'flow', path: [{ edge: 'e', text: 'goes' }] }],
})

test('the map names every problem in one refusal', () => {
  assert.equal(mapProblem(MAP()), null)
  const map = MAP()
  map.nodes[0].name = ''
  delete map.nodes[1].what
  map.edges[0].label = 'x'.repeat(30)
  map.gaps = [{ node: 'nope', name: 'n', why: 'w' }]
  const problem = mapProblem(map)
  assert.match(problem, /^4 problems: /)
  for (const p of [/node a needs a name/, /node b needs "what"/, /edge e needs a label/, /gaps: at most 6/]) assert.match(problem, p)
  // One problem reads as before.
  const one = MAP(); one.nodes[0].name = ''
  assert.match(mapProblem(one), /^node a needs a name/)
})

test('the walkthrough names every problem in one refusal, its map\'s included', () => {
  const ranges = { 'a.rb': [[1, 5]], 'b.rb': [[10, 12]] }
  const note = (lines) => ({ lines, text: 't', basis: 'claim' })
  const w = {
    summary: [{ label: 'Fix', text: 'fixed' }],
    chapters: [
      { title: 'one', changes: [{ file: 'a.rb', what: 'w', notes: [note([75, 80])] }] },
      { title: 'two', changes: [{ file: 'b.rb', notes: [note([10, 11])] }] },
    ],
    map: { ...MAP(), gaps: [{}] },
  }
  const problem = walkthroughProblem(w, ranges)
  assert.match(problem, /^\d+ problems: /)
  for (const p of [/chapter 1, change 1 \(a\.rb\), note 1: lines 75-80 are not near/, /chapter 2, change 1 \(b\.rb\) needs "what"/, /map: gaps: at most 6/]) assert.match(problem, p)
  assert.doesNotMatch(problem, /not in the walkthrough/, 'a change with a problem still counts as explained')
})

test('the sign-off page names every problem in one refusal', () => {
  const s = { goals: [{ step: 1, text: 'g', proof: 'browser check' }], lane: { lane: 'light', why: 'small', flag: false }, branch: 'b', base: 'main',
    setup: [{ label: 'Browser' }], terms: [{ word: 'flow' }], map: { ...MAP(), edges: [{ ...MAP().edges[0], label: '' }] } }
  const problem = signoffProblem(s)
  for (const p of [/setup 1 needs a label and a value/, /term 1 needs "word"/, /map: edge e needs a label/]) assert.match(problem, p)
  assert.match(problem, /^3 problems: /)
})

test('a finding may duplicate one from the other review: second review and fix comments both accept it', () => {
  const copilot = { id: 'r1', source: 'copilot', comment: 11, severity: 'major', title: 'focusable tag', verdict: 'fixed', commit: 'abc' }
  const verifier = { id: 'r2', source: 'verify', severity: 'major', title: 'tag not focusable', verdict: 'duplicate', duplicate_of: 'r1' }
  const findings = [copilot, verifier]
  // As the second-review gate sees it (its own findings, the Copilot one only as the canonical).
  assert.equal(findingsProblem(findings.filter(f => f.source !== 'copilot'), findings), null)
  // And the other way round, for fix comments.
  const back = [{ ...copilot, verdict: 'duplicate', duplicate_of: 'r2' }, { ...verifier, verdict: 'fixed', commit: 'abc', duplicate_of: undefined }]
  assert.equal(findingsProblem(back.filter(f => f.source === 'copilot'), back), null)
  // A duplicate of nothing is still refused.
  assert.match(findingsProblem([{ ...verifier, duplicate_of: 'r9' }], findings), /names no other finding/)
})

test('second review passes when its duplicate points at a Copilot finding', () => {
  const r = atReview()
  ok(r.answer('codex', [{ angle: 'standards', status: 'complete', findings: [f('st1', 'tag not focusable')] }]))
  update(r.dir, run => ({ ...run, findings: [...run.findings, { id: 'r2', source: 'copilot', comment: 11, severity: 'major', title: 'focusable tag', verdict: 'open' }] }))
  ok(cli(r.dir, 'finding', 'r1', 'duplicate', '--of', 'r2'))
  assert.equal(passProblem(r.dir, load(r.dir), 'second_review'), null)
})
