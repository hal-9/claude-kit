import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, mkdirSync } from 'node:fs'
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
  assert.match(r.started, /name the ones that run: loop\.mjs angles standards trust/)
  const run = load(r.dir)
  const mine = run.reviews.find(v => v.reviewer === 'loop')
  assert.deepEqual(mine.angles, { i18n: 'no_op' })
  assert.equal(mine.request, r.id)
  // Named as required, the skipped angle is already answered; the others still have to be.
  ok(cli(r.dir, 'angles', 'standards', 'trust', 'i18n'))
  ok(r.answer('codex', [{ angle: 'adversarial', status: 'complete', findings: [] }]))
  assert.match(cli(r.dir, 'pass', 'second_review', 'done').stderr, /did not complete: standards \(no answer\), trust \(no answer\)/)
  // Starting again on the same code keeps the request and records nothing twice.
  assert.match(ok(cli(r.dir, 'start', 'second_review')).stdout, /i18n\s+does not apply/)
  assert.equal(load(r.dir).reviews.filter(v => v.reviewer === 'loop').length, 1)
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
