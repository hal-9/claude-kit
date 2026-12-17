import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { globRegex, angleTrigger, angleRecord, anglePlan, anchorProblem } from '../skills/story-loop/scripts/angles.mjs'
import { load, update, REVIEW_SCHEMA } from '../skills/story-loop/scripts/loop.mjs'
import { ledgerFile } from '../skills/story-loop/scripts/ledger.mjs'
import { repo, withRun } from './helpers.mjs'

const LOOP = fileURLToPath(new URL('../skills/story-loop/scripts/loop.mjs', import.meta.url))
const cli = (cwd, ...args) => spawnSync('node', [LOOP, ...args], { cwd, encoding: 'utf8' })
const ok = r => { assert.equal(r.status, 0, r.stderr); return r }

test('a glob matches paths the way a team writes them', () => {
  assert.ok(globRegex('lib/**/*.rb').test('lib/a/b.rb'))
  assert.ok(globRegex('lib/**/*.rb').test('lib/b.rb'))
  assert.ok(!globRegex('lib/**/*.rb').test('lib/b.js'))
  assert.ok(globRegex('app/**').test('app/x/y.tsx'))
  assert.ok(!globRegex('config/locales/**').test('config/routes.rb'))
  assert.ok(globRegex('src/*.{js,ts}').test('src/a.ts'))
  assert.ok(!globRegex('src/*.{js,ts}').test('src/deep/a.ts'))
})

test('an angle\'s path condition is read only when its sentence is paths and nothing else', () => {
  assert.deepEqual(angleTrigger('Only applies when the diff touches config/locales/**. If it does not, return a clean no-op.'), ['config/locales/**'])
  assert.deepEqual(angleTrigger('Only applies when the diff touches app/** (Ruby, HAML/ERB views, or javascript that renders lists), lib/**/*.rb, or db/migrate/**; otherwise return a clean no-op.'),
    ['app/**', 'lib/**/*.rb', 'db/migrate/**'])
  // A second condition that is not a path is a judgement: the angle runs and decides itself.
  assert.equal(angleTrigger('Only applies when the diff touches app/models/** or the PR claims to revoke access. Otherwise no-op.'), null)
  assert.equal(angleTrigger('Only applies when the diff changes a public method on a model (app/models/**).'), null)
  assert.equal(angleTrigger('Review this change at every trust boundary.'), null)
  assert.equal(angleTrigger(null), null)
})

test('a path condition with a brace group is split only outside the braces; a malformed one is left to the angle', () => {
  const full = 'Only applies when the diff touches {app/**,lib/**}.'
  assert.deepEqual(angleTrigger(full), ['{app/**,lib/**}'])
  const plan = files => anglePlan({ angles: [{ name: 'x', prompt: full }], files })[0].run
  assert.equal(plan(['lib/a.rb']), true)
  assert.equal(plan(['app/x/y.rb']), true)
  assert.equal(plan(['config/routes.rb']), false)
  assert.deepEqual(angleTrigger('Only applies when the diff touches src/*.{js,ts}, or db/**.'), ['src/*.{js,ts}', 'db/**'])
  const src = files => anglePlan({ angles: [{ name: 'x', prompt: 'Only applies when the diff touches src/*.{js,ts} or db/**.' }], files })[0].run
  assert.equal(src(['src/a.ts']), true)
  assert.equal(src(['src/deep/a.ts', 'README.md']), false)
  // Prose beside the paths, or braces that do not balance: the loop cannot tell, so the angle runs and decides.
  assert.equal(angleTrigger('Only applies when the diff touches {app/**,lib/**} or anything the PR says is risky.'), null)
  assert.equal(angleTrigger('Only applies when the diff touches {app/**,lib/**.'), null)
  assert.equal(angleTrigger('Only applies when the diff touches app/**},lib/**.'), null)
  assert.equal(anglePlan({ angles: [{ name: 'x', prompt: 'Only applies when the diff touches {app/**,lib/**.' }], files: ['z.md'] })[0].run, true)
})

const entry = (run, findings) => ({ run, findings })
test('an angle whose findings are rarely fixed runs on the smaller model; one that earns fixes stays', () => {
  const entries = [
    entry('a', { 'angle standards:rejected': 4, 'angle standards:fixed': 0, 'codex:fixed': 3 }),
    entry('b', { 'angle-standards:rejected': 3 }),
    entry('c', { 'angle standards:rejected': 2, 'angle standards:duplicate': 5, 'angle input-validation:fixed': 2, 'angle input-validation:rejected': 6 }),
  ]
  assert.deepEqual(angleRecord(entries, 'standards'), { runs: 3, findings: 9, fixed: 0 })
  const plan = anglePlan({ angles: [{ name: 'standards', prompt: null }, { name: 'input-validation', prompt: 'Review trust boundaries.' },
    { name: 'i18n', prompt: 'Only applies when the diff touches config/locales/**.' }], files: ['app/a.rb'], entries })
  assert.deepEqual(plan.map(a => [a.name, a.run, a.tier ?? null]), [['standards', true, 'sonnet'], ['input-validation', true, 'opus'], ['i18n', false, null]])
  assert.match(plan[0].why, /0 of its last 9 findings were fixed, over 3 runs/)
  assert.match(plan[2].why, /no changed file matches config\/locales\/\*\*/)
  // Too little history says nothing: two runs, or seven findings, leave the angle where it is.
  assert.equal(anglePlan({ angles: [{ name: 'standards' }], files: [], entries: entries.slice(0, 2) })[0].tier, 'opus')
  // A fix rate back at the threshold lifts it again.
  assert.equal(anglePlan({ angles: [{ name: 'standards' }], files: [], entries: [...entries, entry('d', { 'angle standards:fixed': 2 })] })[0].tier, 'opus')
})

test('a noisy angle that still earns a fix per run keeps the larger model: the rate is not the only thing measured', () => {
  // 3 of 30 findings fixed (10%) over 3 runs: noisy, but it caught a real defect every run.
  const noisy = ['a', 'b', 'c'].map(run => entry(run, { 'angle standards:fixed': 1, 'angle standards:rejected': 9 }))
  const plan = anglePlan({ angles: [{ name: 'standards' }], files: [], entries: noisy })[0]
  assert.equal(plan.tier, 'opus')
  assert.match(plan.why, /3 fixes over 3 runs/)
  // Below the floor the rate decides again; the floor is graph.json's to tune.
  const fewer = [...noisy.slice(0, 2), entry('c', { 'angle standards:rejected': 10 })]
  assert.equal(anglePlan({ angles: [{ name: 'standards' }], files: [], entries: fewer })[0].tier, 'sonnet')
  assert.equal(anglePlan({ angles: [{ name: 'standards' }], files: [], entries: noisy, rule: { fixed_per_run: 2 } })[0].tier, 'sonnet')
})

// A run at the second review, in a repo with two repo angles and a standards file.
function atReview({ ledger = [] } = {}) {
  const { dir } = repo()
  writeFileSync(join(dir, 'orders.js'), 'export const edit = (user, order) => true\n')
  writeFileSync(join(dir, 'CLAUDE.md'), '# Rules\n\n- Every controller action checks the owner before it writes.\n')
  writeFileSync(join(dir, '.devloops'), `version: 1
gates:
  draft:
    angles:
      - name: i18n
        prompt: Only applies when the diff touches config/locales/**. If it does not, return a clean no-op.
      - name: trust
        prompt: Review this change at every trust boundary.
`)
  spawnSync('git', ['add', '.'], { cwd: dir }); spawnSync('git', ['commit', '-qm', 'orders'], { cwd: dir })
  withRun(dir)
  if (ledger.length) { const file = ledgerFile(dir); mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, ledger.map(e => JSON.stringify(e)).join('\n') + '\n') }
  update(dir, r => { for (const id of ['contract', 'build', 'quality', 'test_review', 'verify']) r.stages[id].status = 'passed'; return r })
  const started = ok(cli(dir, 'start', 'second_review')).stdout
  const id = started.match(/review request: (\S+)/)[1]
  let n = 0
  const answer = (reviewer, angles) => {
    const file = join(dir, '.start-story', `answer-${++n}.json`)
    writeFileSync(file, JSON.stringify({ schema: REVIEW_SCHEMA, request: id, reviewer, angles }))
    return cli(dir, 'review', reviewer, file, '--request', id)
  }
  return { dir, id, started, answer }
}

test('start second_review plans the angles: one the diff cannot concern is answered by the loop, on the record', () => {
  const r = atReview({ ledger: ['a', 'b', 'c'].map(run => ({ run, findings: { 'angle trust:rejected': 3 } })) })
  assert.match(r.started, /i18n\s+does not apply \(recorded\)\s+— no changed file matches config\/locales\/\*\*/)
  assert.match(r.started, /standards\s+run on story-loop:angle-opus/)
  assert.match(r.started, /trust\s+run on story-loop:angle-sonnet\s+— 0 of its last 9 findings were fixed, over 3 runs/)
  const run = load(r.dir)
  const mine = run.reviews.find(v => v.reviewer === 'loop')
  assert.deepEqual(mine.angles, { i18n: 'no_op' })
  assert.equal(mine.request, r.id)
  // Required from the start, the skipped angle is already answered; the others still have to be.
  ok(cli(r.dir, 'angles', 'standards', 'trust', 'i18n'))
  ok(r.answer('codex', [{ angle: 'adversarial', status: 'complete', findings: [] }]))
  assert.match(cli(r.dir, 'pass', 'second_review', 'done').stderr, /did not complete: standards \(no answer\), trust \(no answer\)/)
  // Starting again on the same code keeps the request and records nothing twice.
  assert.match(ok(cli(r.dir, 'start', 'second_review')).stdout, /i18n\s+does not apply/)
  assert.equal(load(r.dir).reviews.filter(v => v.reviewer === 'loop').length, 1)
})

const done = (angle) => [{ angle, status: 'complete', findings: [] }]
test('the loop\'s own no-op is never the review: an immediate pass is refused, and the request names every angle it needs', () => {
  const r = atReview()
  assert.deepEqual(load(r.dir).stages.second_review.request.angles, ['standards', 'i18n', 'trust'], 'registered when the request is made, skipped angles included')
  assert.doesNotMatch(r.started, /loop\.mjs angles/, 'no registration call to make')
  const pass = cli(r.dir, 'pass', 'second_review', 'done')
  assert.equal(pass.status, 1)
  assert.match(pass.stderr, /independent reviewer/)
  assert.match(pass.stderr, /standards \(no answer\), trust \(no answer\)/)
  assert.doesNotMatch(pass.stderr, /i18n/, 'the recorded no-op answers the angle the diff cannot concern')
})

test('the independent review and the planned angles are both required, in either arrival order', () => {
  for (const order of [['codex', 'angle-standards', 'angle-trust'], ['angle-trust', 'angle-standards', 'codex']]) {
    const r = atReview()
    const angleOf = { codex: 'adversarial', 'angle-standards': 'standards', 'angle-trust': 'trust' }
    for (const [i, who] of order.entries()) {
      ok(r.answer(who, done(angleOf[who])))
      const problem = cli(r.dir, 'pass', 'second_review', 'done')
      assert.equal(problem.status, i === order.length - 1 ? 0 : 1, `${order.join(' → ')} after ${who}: ${problem.stderr}`)
    }
  }
})

test('standards alone, independent alone, or an independent answer calling itself standards do not complete the review', () => {
  const r = atReview()
  ok(r.answer('angle-standards', done('standards')))
  ok(r.answer('angle-trust', done('trust')))
  assert.match(cli(r.dir, 'pass', 'second_review', 'done').stderr, /independent reviewer/)
  const s = atReview()
  ok(s.answer('codex', [{ angle: 'standards', status: 'complete', findings: [] }, { angle: 'trust', status: 'complete', findings: [] }]))
  assert.match(cli(s.dir, 'pass', 'second_review', 'done').stderr, /did not complete: standards \(no answer\), trust \(no answer\)/, 'the reviewer\'s own angles are not the dedicated agents')
})

test('a failed, incomplete or no-op-only independent review cannot satisfy it; a retry that completes does', () => {
  const r = atReview()
  ok(r.answer('angle-standards', done('standards')))
  ok(r.answer('angle-trust', done('trust')))
  ok(r.answer('codex', [{ angle: 'adversarial', status: 'failed', note: 'timed out', findings: [] }]))
  assert.match(cli(r.dir, 'pass', 'second_review', 'done').stderr, /independent review did not complete \(codex: adversarial failed\)/)
  ok(r.answer('codex', [{ angle: 'adversarial', status: 'complete', findings: [] }, { angle: 'edges', status: 'incomplete', findings: [] }]))
  assert.match(cli(r.dir, 'pass', 'second_review', 'done').stderr, /independent review did not complete/)
  ok(r.answer('codex', [{ angle: 'adversarial', status: 'no_op', note: 'nothing to say', findings: [] }]))
  assert.match(cli(r.dir, 'pass', 'second_review', 'done').stderr, /independent review did not complete/)
  ok(r.answer('codex', [{ angle: 'adversarial', status: 'complete', findings: [] }]))
  ok(cli(r.dir, 'pass', 'second_review', 'done'))
})

test('a transcription takes the role of the free text it transcribes', () => {
  const r = atReview()
  ok(r.answer('angle-standards', done('standards')))
  ok(r.answer('angle-trust', done('trust')))
  const text = join(r.dir, '.start-story', 'codex.txt')
  writeFileSync(text, 'No blocking findings.\n')
  ok(cli(r.dir, 'review', 'codex', text, '--request', r.id))
  const sha = load(r.dir).review.sha256
  const t = join(r.dir, '.start-story', 'transcript.json')
  // Recorded under an angle's name, it is still the reviewer's transcription.
  writeFileSync(t, JSON.stringify({ schema: REVIEW_SCHEMA, request: r.id, reviewer: 'angles', transcribes: sha, angles: done('adversarial') }))
  ok(cli(r.dir, 'review', 'angles', t, '--request', r.id))
  ok(cli(r.dir, 'pass', 'second_review', 'done'))
  // And an angle's free text transcribed under a reviewer's name is still the angle's.
  const a = atReview()
  ok(a.answer('codex', done('adversarial')))
  ok(a.answer('angle-standards', done('standards')))
  const at = join(a.dir, '.start-story', 'trust.txt')
  writeFileSync(at, 'trust: nothing found\n')
  ok(cli(a.dir, 'review', 'angle-trust', at, '--request', a.id))
  writeFileSync(t, JSON.stringify({ schema: REVIEW_SCHEMA, request: a.id, reviewer: 'codex', transcribes: load(a.dir).review.sha256, angles: done('trust') }))
  ok(cli(a.dir, 'review', 'codex', t, '--request', a.id))
  ok(cli(a.dir, 'pass', 'second_review', 'done'))
})

test('resuming the same request keeps its plan, manual additions and answers, and records no second no-op', () => {
  const r = atReview()
  ok(cli(r.dir, 'angles', 'security'))
  ok(r.answer('codex', done('adversarial')))
  const again = ok(cli(r.dir, 'start', 'second_review')).stdout
  assert.equal(again.match(/review request: (\S+)/)[1], r.id)
  const run = load(r.dir)
  assert.deepEqual(run.stages.second_review.request.angles, ['standards', 'i18n', 'trust', 'security'])
  assert.equal(run.reviews.filter(v => v.reviewer === 'loop').length, 1)
  ok(r.answer('angle-standards', done('standards')))
  ok(r.answer('angle-trust', done('trust')))
  assert.match(cli(r.dir, 'pass', 'second_review', 'done').stderr, /security \(no answer\)/)
  ok(r.answer('angle-security', done('security')))
  ok(cli(r.dir, 'pass', 'second_review', 'done'))
})

test('a request from before the angles were recorded asks for a fresh review; a start makes one', () => {
  const r = atReview()
  ok(r.answer('codex', [{ angle: 'standards', status: 'complete', findings: [] }]))
  update(r.dir, x => { delete x.stages.second_review.request.angles; return x })
  assert.match(cli(r.dir, 'pass', 'second_review', 'done').stderr, /was made before .*angles.*loop\.mjs start second_review again/)
  const next = ok(cli(r.dir, 'start', 'second_review')).stdout.match(/review request: (\S+)/)[1]
  assert.notEqual(next, r.id)
  assert.deepEqual(load(r.dir).stages.second_review.request.angles, ['standards', 'i18n', 'trust'])
})

test('a plan that cannot be built still requires standards and every configured angle, and says so', () => {
  const r = atReview()
  update(r.dir, x => { x.stages.second_review.status = 'blocked'; x.base = 'no-such-base'; x.reviews = []; return x })
  const out = ok(cli(r.dir, 'start', 'second_review')).stdout
  assert.match(out, /angle plan could not be built/)
  assert.deepEqual(load(r.dir).stages.second_review.request.angles, ['standards', 'i18n', 'trust'])
})

// ---- the delta review's baseline -----------------------------------------------------
const answerFor = (dir, id, reviewer, angle) => {
  const file = join(dir, '.start-story', `${reviewer}-${id}.json`)
  writeFileSync(file, JSON.stringify({ schema: REVIEW_SCHEMA, request: id, reviewer, angles: done(angle) }))
  return ok(cli(dir, 'review', reviewer, file, '--request', id))
}
const cover = (dir, id, angles = ['standards', 'trust']) => { answerFor(dir, id, 'codex', 'adversarial'); for (const a of angles) answerFor(dir, id, `angle-${a}`, a) }
const restart = dir => {
  update(dir, x => { x.stages.second_review.status = 'blocked'; return x })
  const out = ok(cli(dir, 'start', 'second_review')).stdout
  return { out, id: out.match(/review request: (\S+)/)[1], patch: readFileSync(out.match(/review diff: (\S+)/)[1], 'utf8') }
}
const fix = (dir, file, text) => { writeFileSync(join(dir, file), text); spawnSync('git', ['add', file], { cwd: dir }); spawnSync('git', ['commit', '-qm', `fix ${file}`], { cwd: dir }) }

test('retargeting at unchanged HEAD reviews the whole new diff, every file it exposes', () => {
  const { dir, git } = repo()
  writeFileSync(join(dir, 'one.js'), 'export const one = 1\n'); git('add', '.'); git('commit', '-qm', 'one')
  git('branch', 'release')
  writeFileSync(join(dir, 'two.js'), 'export const two = 2\n'); git('add', '.'); git('commit', '-qm', 'two')
  withRun(dir, { base: 'release' })
  update(dir, r => { for (const id of ['contract', 'build', 'quality', 'test_review', 'verify']) r.stages[id].status = 'passed'; return r })
  const first = ok(cli(dir, 'start', 'second_review')).stdout.match(/review request: (\S+)/)[1]
  cover(dir, first, ['standards'])
  update(dir, r => ({ ...r, base: 'main' }))
  const again = restart(dir)
  assert.notEqual(again.id, first)
  assert.match(again.out, /review scope: full/)
  assert.match(again.patch, /^diff --git a\/one\.js/m, 'the file the new base exposes')
  assert.match(again.patch, /^diff --git a\/two\.js/m)
})

test('a review interrupted after the loop\'s no-op is no baseline: the next request covers the original change too', () => {
  const r = atReview()
  fix(r.dir, 'orders.js', 'export const edit = (user, order) => order.owner === user\n')
  const again = restart(r.dir)
  assert.match(again.out, /review scope: full, blind \(first review of this story\)/)
  assert.match(again.patch, /^diff --git a\/CLAUDE\.md/m, 'the change nobody reviewed is in the patch')
})

test('a completed review that asked for a fix is the baseline: a small fix is a delta, tests only are a delta, a large change is full', () => {
  const r = atReview()
  cover(r.dir, r.id)
  update(r.dir, x => { x.stages.second_review.status = 'running'; return x })
  // It sent a fix back and never passed: still a complete review of its code.
  fix(r.dir, 'orders.js', 'export const edit = (user, order) => order.owner === user\n')
  const small = restart(r.dir)
  assert.match(small.out, /review scope: delta since/)
  assert.doesNotMatch(small.patch, /CLAUDE\.md/, 'the reviewed rest of the branch is not reviewed again')
  // An incomplete newer request does not move the baseline: tests-only since the complete one still counts from it.
  fix(r.dir, 'orders.test.js', 'test("edit", () => {})\n')
  const tests = restart(r.dir)
  assert.match(tests.out, /review scope: delta since/)
  assert.doesNotMatch(tests.out, /only tests changed/, 'the unreviewed fix is application code')
  assert.match(tests.patch, /^diff --git a\/orders\.js/m, 'still from the complete review, so the unreviewed fix is in it')
  // Same tree: the same request.
  assert.equal(restart(r.dir).id, tests.id)
  // Once that request is answered, a commit of tests only is the test-only delta.
  cover(r.dir, tests.id)
  fix(r.dir, 'orders.test.js', 'test("edit", () => { expect(1).toBe(1) })\n')
  const only = restart(r.dir)
  assert.match(only.out, /review scope: delta since .*only tests changed/)
  assert.doesNotMatch(only.patch, /^diff --git a\/orders\.js/m)
  fix(r.dir, 'big.js', Array.from({ length: 40 }, (_, i) => `export const x${i} = ${i}`).join('\n') + '\n')
  assert.match(restart(r.dir).out, /review scope: full, blind \(the change since the last review/)
})

test('a baseline whose answers changed on disk, or whose commit left the history, is not reused', () => {
  const r = atReview()
  cover(r.dir, r.id)
  const run = load(r.dir)
  writeFileSync(run.reviews.find(v => v.reviewer === 'codex').output, '{"tampered":true}')
  fix(r.dir, 'orders.js', 'export const edit = (user, order) => order.owner === user\n')
  assert.match(restart(r.dir).out, /review scope: full/)
  const s = atReview()
  cover(s.dir, s.id)
  spawnSync('git', ['commit', '-q', '--amend', '-m', 'orders, reworded', '--allow-empty'], { cwd: s.dir })
  fix(s.dir, 'orders.js', 'export const edit = (user, order) => order.owner === user\n')
  assert.match(restart(s.dir).out, /review scope: full/, 'the reviewed commit is not an ancestor of HEAD any more')
})

test('a minor finding that points at nothing is settled without triage; one that claims to be serious is flagged, not dropped', () => {
  const r = atReview()
  const out = ok(r.answer('angle-standards', [{ angle: 'standards', status: 'complete', findings: [
    { id: 'a', severity: 'minor', title: 'cites a rule that is there', file: 'orders.js', line: 1, rule: { file: 'CLAUDE.md', quote: 'every controller action checks the   owner' } },
    { id: 'b', severity: 'minor', title: 'cites a rule nobody wrote', file: 'orders.js', line: 1, rule: { file: 'CLAUDE.md', quote: 'services never call other services' } },
    { id: 'c', severity: 'minor', title: 'a named smell', file: 'orders.js', line: 1, smell: 'pass-through function' },
    { id: 'd', severity: 'minor', title: 'neither a rule nor a smell', file: 'orders.js', line: 1 },
    { id: 'e', severity: 'minor', title: 'a line the file does not have', file: 'orders.js', line: 40, smell: 'long chain' },
    { id: 'f', severity: 'major', title: 'serious, in a file that is not there', file: 'nowhere.js', line: 3, smell: 'x' },
  ] }])).stdout
  const by = Object.fromEntries(load(r.dir).findings.map(f => [f.sources[0].split('/').at(-1), f]))
  assert.deepEqual(['a', 'b', 'c', 'd', 'e', 'f'].map(k => by[k].verdict), ['open', 'rejected', 'open', 'rejected', 'rejected', 'open'])
  assert.match(by.b.note, /not sent to triage: CLAUDE\.md does not contain the rule it quotes/)
  assert.match(by.d.note, /quotes the documented rule it breaks .* or names the smell/)
  assert.match(by.e.note, /orders\.js:40, but the file has 2 lines/)
  assert.match(by.f.anchor, /nowhere\.js, which is not in this code/)
  assert.match(out, /\[rejected, not sent to triage/)
  assert.match(out, /\[check first: it points at nowhere\.js/)
  // Outside the standards angle only the place is checked: no rule or smell is asked for.
  ok(r.answer('codex', [{ angle: 'adversarial', status: 'complete', findings: [{ id: 'g', severity: 'minor', title: 'edge case', file: 'orders.js', line: 1 }] }]))
  assert.equal(load(r.dir).findings.at(-1).verdict, 'open')
})

test('anchorProblem never reads outside the checkout', () => {
  const { dir } = repo()
  assert.match(anchorProblem(dir, { file: '../../etc/passwd', line: 1 }, 'security'), /not in this code/)
})

test('globRegex expands wildcards inside brace alternatives without throwing', () => {
  const re = globRegex('{*.js,app/**/*.rb}')
  assert.ok(re.test('index.js'))
  assert.ok(re.test('app/models/user.rb'))
  assert.ok(!re.test('app/models/user.py'))
})

test('test-only delta skips non-standards repo angles unless their path trigger targets tests', () => {
  const isTest = f => /(?:^|\/)spec\//.test(f) || /\.test\./.test(f)
  const angles = [
    { name: 'standards', prompt: null },
    { name: 'input-validation', prompt: 'Review trust boundaries.' },
    { name: 'query-performance', prompt: 'Only applies when the diff touches app/**.' },
    { name: 'spec-style', prompt: 'Only applies when the diff touches spec/**.' },
  ]
  const delta = anglePlan({ angles, files: ['spec/models/user_spec.rb'], scope: 'delta', isTest })
  assert.deepEqual(delta.map(a => [a.name, a.run]), [
    ['standards', true],
    ['input-validation', false],
    ['query-performance', false],
    ['spec-style', true],
  ])
  assert.match(delta[1].why, /test files only/)
  // Full review still runs all applicable angles.
  const full = anglePlan({ angles, files: ['spec/models/user_spec.rb'], scope: 'full', isTest })
  assert.equal(full.find(a => a.name === 'input-validation').run, true)
})

test('cold repo angle with zero fixes across recent runs drops to sonnet on delta rounds while keeping opus on full', () => {
  const angles = [
    { name: 'standards', prompt: null },
    { name: 'blast-radius', prompt: 'Check blast radius.' },
    { name: 'input-validation', prompt: 'Check auth.' },
  ]
  const entries = [
    entry('r1', { 'angle standards:rejected': 2, 'angle input-validation:fixed': 1 }),
    entry('r2', { 'angle standards:rejected': 2 }),
    entry('r3', { 'angle blast-radius:rejected': 1 }),
  ]
  const delta = anglePlan({ angles, files: ['app/a.rb'], entries, scope: 'delta' })
  assert.equal(delta.find(a => a.name === 'standards').tier, 'opus', 'standards stays opus')
  assert.equal(delta.find(a => a.name === 'blast-radius').tier, 'sonnet', '0 fixes over 3 runs -> sonnet on delta')
  assert.equal(delta.find(a => a.name === 'input-validation').tier, 'opus', 'had a fix -> stays opus')
  const full = anglePlan({ angles, files: ['app/a.rb'], entries, scope: 'full' })
  assert.equal(full.find(a => a.name === 'blast-radius').tier, 'opus', 'full review keeps opus')
})
