// The loop.mjs refusals run sc-159631 paid for (31 in one run): a refusal that does not say
// what to do next costs another round, and one that names one problem of five costs five.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { load, update, passProblem, findingsProblem, mapProblem, walkthroughProblem, signoffProblem, angleBrief, REVIEW_SCHEMA } from '../skills/story-loop/scripts/loop.mjs'
import { ledgerEntry } from '../skills/story-loop/scripts/ledger.mjs'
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
  ok(cli(r.dir, 'finding', 'r1', 'rejected', 'the before_action checks the owner', '--impact', 'any editor could edit any flow, if it were real'))
  const first = r.id
  r.nextRound()
  const out = ok(r.answer('codex', [{ angle: 'standards', status: 'complete', findings: [f('st1', 'round two: a different defect')] }])).stdout
  ok(r.answer('angle-standards', [{ angle: 'standards', status: 'complete', findings: [] }]))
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

test('a component names its long what, why and practice how at once', () => {
  const map = MAP()
  Object.assign(map.nodes[0], { what: 'x'.repeat(161), why: 'x'.repeat(201), practices: [{ id: 'eager-loading', state: 'follows', how: 'x'.repeat(201) }] })
  const problem = mapProblem(map)
  assert.match(problem, /^3 problems: /)
  for (const p of [/node a needs "what"/, /node a needs "why"/, /node a, practice eager-loading needs "how"/]) assert.match(problem, p)
})

test('a component names every field it got wrong, and every bad practice', () => {
  const map = MAP()
  Object.assign(map.nodes[0], { name: '', layer: 2, precedent: { file: 'x'.repeat(301), text: 't' }, pattern: { id: 'service-object' },
    practices: [null, { id: 'bounded-lists', state: 'maybe' }] })
  delete map.nodes[1].layer
  const problem = mapProblem(map)
  assert.match(problem, /^8 problems: /)
  for (const p of [/node a needs a name/, /node a: layer is the index of its column, 0 to 1 /, /node b: layer is the index/, /node a: precedent names/, /the pattern needs "why"/, /the pattern needs "cost"/,
    /the practice "undefined" is not in the catalog/, /practice bounded-lists: state is follows or breaks/]) assert.match(problem, p)
})

test('a null pattern keeps its one message, and a list that is too long keeps what came before', () => {
  const none = MAP(); none.nodes[0].pattern = null
  assert.equal(mapProblem(none), 'node a: the pattern "undefined" is not in the catalog (loop.mjs patterns lists it); leave the pattern out when none fits, and report what is missing under "gaps"')
  const map = MAP()
  Object.assign(map.nodes[0], { what: 'x'.repeat(161), practices: Array(5).fill({ id: 'eager-loading', state: 'follows', how: 'h' }) })
  const problem = mapProblem(map)
  assert.match(problem, /^2 problems: /)
  for (const p of [/node a needs "what"/, /node a: practices is a list of at most 4/]) assert.match(problem, p)
})

test('as built, a component with a long text still owns its changed files', () => {
  const ranges = { 'a.rb': [[1, 5]] }
  const map = MAP()
  delete map.edges; delete map.flows
  Object.assign(map.nodes[0], { what: 'x'.repeat(161), files: ['a.rb'] })
  map.nodes[1].state = 'existing'
  assert.match(mapProblem(map, { ranges }), /^node a needs "what"[^]*\(at most 160 characters\)$/)
  map.nodes[0].state = 'existing'
  const both = mapProblem(map, { ranges })
  for (const p of [/node a needs "what"/, /node a is marked existing, but a\.rb changed/]) assert.match(both, p)
})

test('the text limits map.md states are the ones the check holds', () => {
  const doc = readFileSync(new URL('../skills/story-loop/stages/map.md', import.meta.url), 'utf8')
  const bullet = doc.match(/^- \*\*Limits\*\*[^]*?(?=\n- |\n\n)/m)[0].replace(/\s+/g, ' ')
  const pattern = o => ({ id: 'service-object', why: 'w', cost: 'c', ...o })
  const decision = o => ({ title: 't', chose: 'c', over: 'o', why: 'w', ...o })
  const rows = [
    [/`lead` (\d+)/, (m, t) => { m.lead = t }],
    [/a layer (\d+)/, (m, t) => { m.layers[0] = t }],
    [/node's `name` (\d+)/, (m, t) => { m.nodes[0].name = t }],
    [/`kind` (\d+)/, (m, t) => { m.nodes[0].kind = t }],
    [/`what` (\d+)/, (m, t) => { m.nodes[0].what = t }],
    [/`what` \d+, `why` (\d+)/, (m, t) => { m.nodes[0].why = t }],
    [/precedent `text`[^;]*? (\d+);/, (m, t) => { m.nodes[0].precedent = { file: 'a.rb', text: t } }],
    [/pattern `why`[^;]*? (\d+);/, (m, t) => { m.nodes[0].pattern = pattern({ why: t }) }],
    [/`cost`[^;]*? (\d+);/, (m, t) => { m.nodes[0].pattern = pattern({ cost: t }) }],
    [/practice `how`[^;]*? (\d+);/, (m, t) => { m.nodes[0].practices = [{ id: 'eager-loading', state: 'follows', how: t }] }],
    [/hop's `text` (\d+)/, (m, t) => { m.flows[0].path[0].text = t }],
    [/flow's `title` (\d+)/, (m, t) => { m.flows[0].title = t }],
    [/decision's `title` (\d+)/, (m, t) => { m.decisions = [decision({ title: t })] }],
    [/`chose` and `over` (\d+)/, (m, t) => { m.decisions = [decision({ chose: t })] }],
    [/`chose` and `over` (\d+)/, (m, t) => { m.decisions = [decision({ over: t })] }],
    [/`over` \d+ each, `why` (\d+)/, (m, t) => { m.decisions = [decision({ why: t })] }],
    [/`evidence` (\d+)/, (m, t) => { m.decisions = [decision({ basis: 'proven', evidence: t })] }],
    [/drift `why` (\d+)/, (m, t) => { m.drift = [{ what: 'a', why: t }] }],
    [/gap's `name` (\d+)/, (m, t) => { m.gaps = [{ node: 'a', name: t, why: 'w' }] }],
    [/`name` \d+ and `why` (\d+)/, (m, t) => { m.gaps = [{ node: 'a', name: 'n', why: t }] }],
    [/at most (\d+) decisions/, (m, t) => { m.decisions = Array.from(t, () => decision()) }],
    [/(\d+) gaps/, (m, t) => { m.gaps = Array.from(t, () => ({ node: 'a', name: 'n', why: 'w' })) }],
  ]
  for (const [stated, set] of rows) {
    const max = Number(bullet.match(stated)?.[1])
    const at = n => { const map = MAP(); set(map, 'x'.repeat(n)); return mapProblem(map) }
    assert.equal(at(max), null, `${stated} at ${max}`)
    assert.notEqual(at(max + 1), null, `${stated} at ${max + 1}`)
  }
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
  const s = { goals: [{ step: 1, text: 'g', proof: 'browser check' }], actor: 'a reader', lane: { lane: 'light', why: 'small', flag: false }, branch: 'b', base: 'main',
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
  ok(r.answer('angle-standards', [{ angle: 'standards', status: 'complete', findings: [] }]))
  update(r.dir, run => ({ ...run, findings: [...run.findings, { id: 'r2', source: 'copilot', comment: 11, severity: 'major', title: 'focusable tag', verdict: 'open' }] }))
  ok(cli(r.dir, 'finding', 'r1', 'duplicate', '--of', 'r2'))
  assert.equal(passProblem(r.dir, load(r.dir), 'second_review'), null)
})

// ---- what every angle is told ----------------------------------------------------
test('angleBrief: the signed decisions, what was left out, and the earlier verdicts with their reasons', () => {
  const run = { lane: { hard: ['stacked on PR 1'] }, findings: [
    { id: 'r1', sources: ['angles/standards/st1'], verdict: 'rejected', title: 'test harness repeated', note: 'per-component test files are the convention' },
    { id: 'r2', sources: ['codex/adversarial/c1@q2'], verdict: 'fixed', title: 'wrong grade', commit: 'abc' },
    { id: 'r3', sources: ['angles/standards/st2'], verdict: 'open', title: 'still open' },
  ] }
  const signoff = { decisions: [{ title: 'Copy into this grade', chose: 'the existing endpoint', over: 'a new endpoint', why: 'the server owns its URLs' }], out: ['Changes to the copy logic itself'] }
  const brief = angleBrief(run, signoff, 'req-1')
  for (const p of [/Copy into this grade: chose the existing endpoint over a new endpoint/, /stacked on PR 1/, /Changes to the copy logic itself/,
    /r1 rejected \(angles\/standards\/st1\): test harness repeated — per-component test files are the convention/, /r2 fixed \(codex\/adversarial\/c1\)/, /at most a `question`/, /reason no longer holds/])
    assert.match(brief, p)
  assert.doesNotMatch(brief, /still open/, 'an open finding is the current review\'s, not history')
  assert.equal(angleBrief({ findings: [] }, null, 'req-1'), null)
})

test('start second_review writes the angle brief and says where it is', () => {
  const r = atReview()
  ok(r.answer('codex', [{ angle: 'standards', status: 'complete', findings: [f('st1', 'harness repeated')] }]))
  ok(cli(r.dir, 'finding', 'r1', 'rejected', 'per-component test files are the convention'))
  const run = load(r.dir)
  const signoffFile = join(r.dir, '.start-story', run.story, 'signoff.json')
  writeFileSync(signoffFile, JSON.stringify({ ...JSON.parse(readFileSync(signoffFile, 'utf8')), decisions: [{ title: 'One lock', chose: 'one write lock', over: 'a lock per control', why: 'simpler' }] }))
  update(r.dir, x => { x.stages.second_review.status = 'blocked'; return x })
  writeFileSync(join(r.dir, 'orders.js'), 'export const edit = (user, order) => order.owner === user\n')
  spawnSync('git', ['commit', '-qam', 'fix'], { cwd: r.dir })
  const out = ok(cli(r.dir, 'start', 'second_review')).stdout
  const path = out.match(/angle brief: (\S+)/)?.[1]
  assert.ok(path, out)
  const brief = readFileSync(path, 'utf8')
  assert.match(brief, /One lock: chose one write lock over a lock per control/)
  assert.match(brief, /r1 rejected \(codex\/standards\/st1\): harness repeated — per-component test files are the convention/)
})

test('the diff under review is a file, and one field of the run or the branch diff is one command', () => {
  const r = atReview()
  ok(r.answer('codex', [{ angle: 'standards', status: 'complete', findings: [] }]))
  update(r.dir, x => { x.stages.second_review.status = 'blocked'; return x })
  writeFileSync(join(r.dir, 'orders.js'), 'export const edit = (user, order) => order.owner === user\n')
  spawnSync('git', ['commit', '-qam', 'fix'], { cwd: r.dir })
  const out = ok(cli(r.dir, 'start', 'second_review')).stdout
  const path = out.match(/review diff: (\S+)/)?.[1]
  assert.ok(path, out)
  // The reviewer reads the patch from disk; the conductor never prints it.
  assert.match(readFileSync(path, 'utf8'), /^diff --git a\/orders\.js/m)
  const branch = ok(cli(r.dir, 'diff')).stdout
  assert.match(readFileSync(branch.match(/diff: (\S+)/)[1], 'utf8'), /orders\.js/)
  assert.match(branch, /do not print the diff/)
  assert.equal(ok(cli(r.dir, 'json', 'story')).stdout.trim(), JSON.stringify(load(r.dir).story))
  assert.equal(ok(cli(r.dir, 'json', 'stages.second_review.status')).stdout.trim(), '"running"')
  assert.equal(ok(cli(r.dir, 'json', 'no.such.field')).stdout.trim(), 'null')
})

test('report-draft renders the facts from the run and leaves marked slots; a filled report is not overwritten', () => {
  const r = atReview()
  ok(r.answer('codex', [{ angle: 'standards', status: 'complete', findings: [f('st1', 'harness repeated')] }]))
  ok(cli(r.dir, 'finding', 'r1', 'parked', 'a scope question: the human decides; first step: ask'))
  const out = ok(cli(r.dir, 'report-draft')).stdout
  const file = out.match(/report draft: (\S+)/)[1]
  const draft = readFileSync(file, 'utf8')
  assert.match(draft, new RegExp(`## story-loop report · ${load(r.dir).story} · head`))
  assert.match(draft, /\| r1 \| \w+ \| harness repeated \| a scope question/)
  assert.match(draft, /1 parked:\n  - r1 \(codex/)
  assert.match(draft, /story-loop:fill/)
  // Drafting again over an unfinished draft is fine; over a finished report it is refused.
  ok(cli(r.dir, 'report-draft'))
  writeFileSync(file, draft.replace(/<!-- story-loop:fill[^>]*-->/g, 'written'))
  assert.match(cli(r.dir, 'report-draft').stderr, /is a finished report \(no open slot\); --force/)
  ok(cli(r.dir, 'report-draft', '--force'))
})

// ---- a severity triage lowered ----------------------------------------------------
const draftOf = r => readFileSync(ok(cli(r.dir, 'report-draft')).stdout.match(/report draft: (\S+)/)[1], 'utf8')
const one = (id, severity) => [{ angle: 'standards', status: 'complete', findings: [f(id, id, severity)] }]
const triage = (r, id, verdict, ...more) => ok(cli(r.dir, 'finding', id, verdict, 'why', ...more))

test('report-draft prints the reviewer\'s rating beside a lowered severity, and an unchanged one as before', () => {
  const r = atReview()
  ok(r.answer('codex', [{ angle: 'standards', status: 'complete', findings: [f('st1', 'lowered'), f('st2', 'kept')] }]))
  triage(r, 'r1', 'parked', '--severity', 'minor')
  triage(r, 'r2', 'parked')
  const draft = draftOf(r)
  assert.match(draft, /\n\| r1 \| minor \(reviewer: major\) \| lowered \| why \|\n\| r2 \| major \| kept \| why \|\n/)
  assert.match(draft, /\n  - r1 \(codex, minor \(reviewer: major\)\) lowered: why\n  - r2 \(codex, major\) kept: why\n/)
})

test('report-draft prints both on rejected, fixed and open findings, and a raised severity alone', () => {
  const r = atReview()
  ok(r.answer('codex', [{ angle: 'standards', status: 'complete', findings: [f('st1', 'a'), f('st2', 'b'), f('st3', 'c'), f('st4', 'd'), f('st5', 'e', 'minor')] }]))
  triage(r, 'r1', 'rejected', '--severity', 'minor')
  triage(r, 'r2', 'fixed', '--severity', 'minor', '--commit', 'HEAD')
  triage(r, 'r3', 'open', '--severity', 'nit')
  triage(r, 'r4', 'fixed', '--commit', 'HEAD')
  triage(r, 'r5', 'parked', '--severity', 'major')
  const draft = draftOf(r)
  assert.match(draft, /\n  - r1 \(codex, minor \(reviewer: major\)\) a: why\n/)
  assert.match(draft, /\n- 2 fixed: r2 minor \(reviewer: major\), r4\n/)
  assert.match(draft, /\n\| r3 \| nit \(reviewer: major\) \| c \| why \|\n/)
  assert.match(draft, /\n\| r5 \| major \| e \| why \|\n/)
})

test('report-draft gives each round\'s finding its own rating when the reviewer reused an id', () => {
  const r = atReview()
  ok(r.answer('codex', one('st1', 'major')))
  triage(r, 'r1', 'parked', '--severity', 'minor')
  r.nextRound()
  ok(r.answer('codex', one('st1', 'blocker')))
  triage(r, 'r2', 'parked', '--severity', 'nit')
  assert.match(draftOf(r), /\n\| r1 \| minor \(reviewer: major\) \|.*\n\| r2 \| nit \(reviewer: blocker\) \|/)
})

test('report-draft counts a duplicate\'s rating for the finding it repeats', () => {
  const r = atReview()
  ok(r.answer('codex', one('st1', 'minor')))
  ok(r.answer('claude', one('s1', 'major')))
  ok(r.answer('angle-security', one('se1', 'minor')))
  ok(cli(r.dir, 'finding', 'r2', 'duplicate', '--of', 'r1'))
  triage(r, 'r1', 'parked', '--severity', 'minor')
  triage(r, 'r3', 'parked')
  const draft = draftOf(r)
  assert.match(draft, /\n\| r1 \| minor \(reviewer: major\) \|/)
  assert.match(draft, /\n\| r3 \| minor \|/)
})

test('report-draft takes no rating from an answer it cannot read or that changed since, and is still written', () => {
  const r = atReview()
  for (const who of ['codex', 'claude', 'angle-standards', 'angle-security']) ok(r.answer(who, one(`${who}-1`, 'major')))
  const text = join(r.dir, '.start-story', 'notes.txt')
  writeFileSync(text, 'looks fine to me')
  ok(cli(r.dir, 'review', 'other', text, '--request', r.id))
  for (const id of ['r1', 'r2', 'r3', 'r4']) triage(r, id, 'parked', '--severity', 'minor')
  const [gone, shapeless, edited] = load(r.dir).reviews.map(v => v.output)
  rmSync(gone)
  writeFileSync(shapeless, '{}')
  writeFileSync(edited, readFileSync(edited, 'utf8').replace('"severity":"major"', '"severity":"blocker"'))
  const draft = draftOf(r)
  for (const id of ['r1', 'r2', 'r3']) assert.match(draft, new RegExp(`\\n\\| ${id} \\| minor \\|`))
  assert.match(draft, /\n\| r4 \| minor \(reviewer: major\) \|/)
})

test('the ledger counts an angle\'s findings under its angle, whatever name the answers were recorded under', () => {
  const run = { story: 'sc-1', stages: {}, findings: [
    { id: 'r1', source: 'angles', sources: ['angles/standards/st1'], verdict: 'rejected' },
    { id: 'r2', source: 'angles', sources: ['angles/query-performance/qp1'], verdict: 'fixed' },
    { id: 'r3', source: 'angle-security', sources: ['angle-security/security/s1@q2'], verdict: 'rejected' },
    { id: 'r4', source: 'codex', sources: ['codex/adversarial/c1'], verdict: 'fixed' },
    { id: 'r5', source: 'copilot', comment: 1, verdict: 'fixed' },
  ] }
  assert.deepEqual(ledgerEntry('/nowhere', run).findings,
    { 'angle standards:rejected': 1, 'angle query-performance:fixed': 1, 'angle security:rejected': 1, 'codex:fixed': 1, 'copilot:fixed': 1 })
})

// ---- findings the human decides on -------------------------------------------------
test('the reviewer\'s explanation is kept on import', () => {
  const r = atReview()
  ok(r.answer('codex', [{ angle: 'standards', status: 'complete', findings: [{ ...f('st1', 'a'), body: 'Copying from grade 7 counts steps against grade 7, not this page\'s grade.' }] }]))
  assert.match(load(r.dir).findings[0].body, /counts steps against grade 7/)
})

test('a parked finding says what it means and what a fix costs, in plain words, before the review passes', () => {
  const r = atReview()
  ok(r.answer('codex', [{ angle: 'standards', status: 'complete', findings: [f('st1', 'fit count uses the wrong grade', 'major'), f('st2', 'name', 'minor')] }]))
  ok(r.answer('angle-standards', [{ angle: 'standards', status: 'complete', findings: [] }]))
  ok(cli(r.dir, 'finding', 'r1', 'parked', 'changes a signed decision'))
  ok(cli(r.dir, 'finding', 'r2', 'rejected', 'style'))
  assert.match(passProblem(r.dir, load(r.dir), 'second_review'), /r1 is parked: say what it means for users or the team \(impact\) and what a fix would cost \(fix_cost\)/)
  ok(cli(r.dir, 'finding', 'r1', 'parked', 'changes a signed decision', '--impact', 'Editors may publish a flow that seems to fit but does not; rare.', '--fix-cost', 'One more build round; the publish check changes too.'))
  const [one] = load(r.dir).findings
  assert.deepEqual([one.impact, one.fix_cost], ['Editors may publish a flow that seems to fit but does not; rare.', 'One more build round; the publish check changes too.'])
  assert.equal(passProblem(r.dir, load(r.dir), 'second_review'), null)
})

test('a major finding rejected without saying what it means is refused; a minor one is not', () => {
  const r = atReview()
  ok(r.answer('codex', [{ angle: 'standards', status: 'complete', findings: [f('st1', 'owner check missing', 'major')] }]))
  ok(r.answer('angle-standards', [{ angle: 'standards', status: 'complete', findings: [] }]))
  ok(cli(r.dir, 'finding', 'r1', 'rejected', 'the before_action checks it'))
  assert.match(passProblem(r.dir, load(r.dir), 'second_review'), /r1 is a rejected major: say what it would mean for users or the team \(impact\)/)
  ok(cli(r.dir, 'finding', 'r1', 'rejected', 'the before_action checks it', '--impact', 'Any editor could change another editor\'s flow, if it were real.'))
  assert.equal(passProblem(r.dir, load(r.dir), 'second_review'), null)
})
