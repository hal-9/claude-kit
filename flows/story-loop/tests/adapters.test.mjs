// Mutation evidence must distinguish behavioural detection from harness failure
// (2026-11-26 audit). Real node:test fixtures through the structured node adapter, and the
// jest/vitest and rspec report readers on their documented JSON shapes.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync, mkdtempSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { load, mutantsProblem } from '../skills/story-loop/scripts/loop.mjs'
import { parseReport, judge, settle, detectAdapter, confirmKill, failFast } from '../skills/story-loop/scripts/adapters.mjs'
import { repo, withRun } from './helpers.mjs'

const SCRIPT = fileURLToPath(new URL('../skills/story-loop/scripts/mutate.mjs', import.meta.url))
const NODE = 'node --test --test-reporter=$STORY_LOOP_NODE_REPORTER --test-reporter-destination=$STORY_LOOP_REPORT'
const mutate = (dir, ...args) => spawnSync('node', [SCRIPT, '--base', 'base', ...args], { cwd: dir, encoding: 'utf8' })
const result = out => JSON.parse(out.match(/RESULT (.*)/)[1])

// base: `before` files; the story's commit: `after` files.
function project(before, after, { run = true } = {}) {
  const r = repo()
  for (const [f, t] of Object.entries(before)) writeFileSync(join(r.dir, f), t)
  r.git('add', '.'); r.git('commit', '-qm', 'base'); r.git('branch', 'base')
  for (const [f, t] of Object.entries(after)) writeFileSync(join(r.dir, f), t)
  r.git('add', '.'); r.git('commit', '-qm', 'story')
  if (run) withRun(r.dir, { base: 'base' })
  return r
}
const BIG = "import { test } from 'node:test'\nimport assert from 'node:assert'\nimport { big } from './calc.mjs'\ntest('big', () => { assert.equal(big(11), true); assert.equal(big(5), false) })\n"

test('a dependency outage after a healthy baseline earns no kill: the failures are infra', () => {
  const flag = join(mkdtempSync(join(tmpdir(), 'sl-outage-')), 'ran-once')
  const outage = `import { test, before } from 'node:test'
import assert from 'node:assert'
import { existsSync, writeFileSync } from 'node:fs'
import { big } from './calc.mjs'
before(() => {
  if (existsSync(${JSON.stringify(flag)})) { const e = new Error('connect ECONNREFUSED 127.0.0.1:5432'); e.code = 'ECONNREFUSED'; throw e }
  writeFileSync(${JSON.stringify(flag)}, '')
})
test('big', () => { assert.equal(big(11), true); assert.equal(big(5), false) })
`
  const { dir } = project({ 'calc.mjs': 'export const big = n => false\n', 'calc.test.mjs': outage }, { 'calc.mjs': 'export const big = n => n > 10\n' })
  const out = mutate(dir, '--test', `${NODE} calc.test.mjs`, 'calc.mjs')
  assert.equal(out.status, 0, out.stderr)
  const r = result(out.stdout)
  assert.deepEqual([r.killed, r.valid, r.infra], [0, 0, 2], 'no assertion ran, so nothing is a kill')
  assert.equal(r.stats.rechecks, 2, 'each setup failure was checked against clean code, which failed too')
  assert.match(out.stdout, /failing on clean code: big \(setup\)/, 'the test that failed on clean code is named, the lead to follow')
  assert.match(mutantsProblem(load(dir).evidence.mutants), /inconclusive/)
})

test('assertion failures and application runtime failures are detected; an equivalent mutant survives on healthy code', () => {
  const source = "export const big = n => n > 10\nexport const pick = o => o === null ? 'none' : o.name\nexport const same = n => n * 1\n"
  const tests = `import { test } from 'node:test'
import assert from 'node:assert'
import { big, pick, same } from './calc.mjs'
test('big', () => { assert.equal(big(11), true); assert.equal(big(5), false) })
test('pick', () => { assert.equal(pick(null), 'none'); assert.equal(pick({ name: 'a' }), 'a') })
test('same', () => { assert.equal(same(4), 4) })
`
  const { dir } = project({ 'calc.mjs': 'export const big = n => false\n', 'calc.test.mjs': tests }, { 'calc.mjs': source })
  const out = mutate(dir, '--test', `${NODE} calc.test.mjs`, 'calc.mjs')
  assert.equal(out.status, 0, out.stderr)
  const m = load(dir).evidence.mutants
  const kind = line => Object.entries(m.kill_kinds).filter(([id]) => id.startsWith(`calc.mjs:${line}:`)).map(([, k]) => k)
  assert.ok(kind(1).includes('assertion'), 'a broken comparison fails an assertion')
  assert.ok(kind(2).includes('runtime'), 'o !== null throws a TypeError in the test body: the clean recheck passed, so it counts')
  // n * 1 -> n * 2 is caught; nothing on healthy code is called broken
  assert.equal(m.infra, 0)
  assert.equal(m.inconclusive, 0)
  const r = result(out.stdout)
  assert.equal(r.killed + r.survived, r.valid)
})

test('a failed deepEqual whose actual holds a function is a reported failure, not a reporter crash', () => {
  const tests = `import { test } from 'node:test'
import assert from 'node:assert'
import { shape } from './calc.mjs'
const fn = () => 1
test('shape', () => { assert.deepEqual(shape(11, fn), { fn, big: true }); assert.deepEqual(shape(10, fn), { fn, big: false }) })
`
  const { dir } = project({ 'calc.mjs': 'export const shape = (n, fn) => ({ fn, big: false })\n', 'calc.test.mjs': tests }, { 'calc.mjs': 'export const shape = (n, fn) => ({ fn, big: n > 10 })\n' })
  const out = mutate(dir, '--test', `${NODE} calc.test.mjs`, 'calc.mjs')
  assert.equal(out.status, 0, out.stderr)
  const r = result(out.stdout)
  assert.ok(r.killed > 0, out.stdout)
  assert.equal(load(dir).evidence.mutants.inconclusive, 0, out.stdout)
  assert.ok(Object.values(load(dir).evidence.mutants.kill_kinds).every(k => k === 'runtime'), out.stdout)
  assert.ok(r.stats.rechecks > 0, 'a runtime kill is rechecked against clean code')

  writeFileSync(join(dir, 'calc.mjs'), 'export const shape = (n, fn) => ({ fn, big: n > 100 })\n')
  const report = join(dir, 'report.jsonl')
  const { NODE_TEST_CONTEXT: _child, ...env } = process.env
  spawnSync('sh', ['-c', `${NODE} calc.test.mjs`], { cwd: dir, env: { ...env, STORY_LOOP_REPORT: report, STORY_LOOP_NODE_REPORTER: fileURLToPath(new URL('../skills/story-loop/scripts/reporters/node-json.mjs', import.meta.url)) } })
  const { failures } = parseReport('node', readFileSync(report, 'utf8'))
  assert.deepEqual(failures.map(f => f.name), ['shape'])
  assert.match(failures[0].message, /^[\s\S]{0,100}loosely deep-equal/)
})

test('a mutant that breaks loading is a collection failure and never enters the score; no tests selected blocks', () => {
  const boot = "export const ready = true\nif (!true) throw new Error('boot failed')\n"
  const tests = "import { test } from 'node:test'\nimport assert from 'node:assert'\nimport { ready } from './boot.mjs'\ntest('ready', () => assert.equal(ready, true))\n"
  const { dir } = project({ 'boot.mjs': 'export const ready = true\n', 'boot.test.mjs': tests }, { 'boot.mjs': boot })
  const out = mutate(dir, '--test', `${NODE} boot.test.mjs`, 'boot.mjs')
  assert.equal(out.status, 0, out.stderr)
  const r = result(out.stdout)
  assert.ok(r.collection >= 1, out.stdout)
  assert.equal(r.valid, r.killed + r.survived)
  assert.ok(!Object.entries(load(dir).evidence.mutants.outcomes).some(([id, o]) => id.startsWith('boot.mjs:2:') && o === 'killed'), 'the load failure is not a kill')

  // A command that selects no tests: the baseline is refused, so no mutant can count.
  const none = mutate(dir, '--test', `${NODE} --test-name-pattern=nothing-matches boot.test.mjs`, 'boot.mjs')
  assert.equal(none.status, 1)
  assert.match(none.stderr, /fails on unmutated code .*no readable report or no tests/)
})

test('an unsupported command is never read by its exit code silently', () => {
  const { dir } = project({ 'calc.mjs': 'export const big = n => false\n', 'calc.test.mjs': BIG }, { 'calc.mjs': 'export const big = n => n > 10\n' })
  assert.match(mutate(dir, '--test', 'node --test calc.test.mjs', 'calc.mjs').stderr, /say how to read this test command's results: --adapter/)
  // A structured adapter whose command writes no report: inconclusive at the baseline, never a kill.
  const silent = mutate(dir, '--adapter', 'node', '--test', 'node --test calc.test.mjs', 'calc.mjs')
  assert.match(silent.stderr, /no readable report or no tests.*\$STORY_LOOP_REPORT/s)
  assert.equal(detectAdapter(`${NODE} x.test.mjs`), 'node')
  assert.equal(detectAdapter('bundle exec rspec --format json --out $STORY_LOOP_REPORT'), 'rspec')
  assert.equal(detectAdapter('npx jest'), null, 'a jest command without a report destination is not assumed')
})

test('a result names the command, subject, adapter and runtime it ran under', () => {
  const { dir, git } = project({ 'calc.mjs': 'export const big = n => false\n', 'calc.test.mjs': BIG }, { 'calc.mjs': 'export const big = n => n > 10\n' })
  assert.equal(mutate(dir, '--test', `${NODE} calc.test.mjs`, 'calc.mjs').status, 0)
  const m = load(dir).evidence.mutants
  const [identity] = Object.values(m.identity)
  assert.deepEqual([identity.command, identity.adapter, identity.tree, identity.merge_base, identity.runtime.node], [`${NODE} calc.test.mjs`, 'node', git('rev-parse', 'HEAD^{tree}'), git('rev-parse', 'base'), process.version])
  const log = JSON.parse(readFileSync(m.logs[0], 'utf8'))
  assert.equal(log.identity.adapter, 'node')
})

test('per-file calls merge in either order; a retry for one file replaces only that file', () => {
  const files = { 'a.mjs': 'export const a = n => n > 1\n', 'b.mjs': 'export const b = n => n < 9\n' }
  const tests = "import { test } from 'node:test'\nimport assert from 'node:assert'\nimport { a } from './a.mjs'\nimport { b } from './b.mjs'\ntest('ab', () => { assert.equal(a(2), true); assert.equal(a(1), false); assert.equal(b(8), true); assert.equal(b(9), false) })\n"
  const aggregates = [['a.mjs', 'b.mjs'], ['b.mjs', 'a.mjs']].map(order => {
    const { dir } = project({ 'a.mjs': 'export const a = n => 0\n', 'b.mjs': 'export const b = n => 0\n', 'ab.test.mjs': tests }, files)
    for (const f of order) assert.equal(mutate(dir, '--test', `${NODE} ab.test.mjs`, f).status, 0)
    const m = load(dir).evidence.mutants
    return { outcomes: m.outcomes, covered: [...m.covered].sort() }
  })
  assert.deepEqual(aggregates[0], aggregates[1])
  assert.deepEqual(aggregates[0].covered, ['a.mjs', 'b.mjs'])
})

// The documented report shapes of the other supported runners.
test('jest/vitest and rspec reports are read by what failed, not by the exit code', () => {
  const jest = (results) => JSON.stringify({ numTotalTests: 1, testResults: results })
  const assertion = parseReport('jest', jest([{ name: 'a.test.js', status: 'failed', assertionResults: [{ fullName: 'a', status: 'failed', failureMessages: ['Error: expect(received).toBe(expected)'], failureDetails: [{ matcherResult: { pass: false } }] }] }]))
  assert.deepEqual(judge({ code: 1 }, 'jest', assertion), { outcome: 'killed', kill_kind: 'assertion' })
  const suite = parseReport('vitest', jest([{ name: 'a.test.ts', status: 'failed', message: 'Test suite failed to run\nerror TS2304: Cannot find name', assertionResults: [] }]))
  assert.equal(judge({ code: 1 }, 'vitest', suite).outcome, 'build')
  const collect = parseReport('jest', jest([{ name: 'a.test.js', status: 'failed', message: 'Test suite failed to run: boom', assertionResults: [] }]))
  assert.deepEqual([judge({ code: 1 }, 'jest', collect).outcome, judge({ code: 1 }, 'jest', collect).recheck], ['collection', true])
  const runtime = parseReport('jest', jest([{ name: 'a', status: 'failed', assertionResults: [{ fullName: 'a', status: 'failed', failureMessages: ["TypeError: Cannot read properties of undefined (reading 'id')"] }] }]))
  const judged = judge({ code: 1 }, 'jest', runtime)
  assert.deepEqual([settle(judged, true).outcome, settle(judged, false).outcome], ['killed', 'infra'])

  const rspec = (examples, outside = 0) => JSON.stringify({ examples, summary: { example_count: examples.length, errors_outside_of_examples_count: outside } })
  assert.equal(judge({ code: 1 }, 'rspec', parseReport('rspec', rspec([{ full_description: 'x', status: 'failed', exception: { class: 'RSpec::Expectations::ExpectationNotMetError', message: 'expected true' } }]))).kill_kind, 'assertion')
  const db = parseReport('rspec', rspec([{ full_description: 'x', status: 'failed', exception: { class: 'PG::ConnectionBad', message: 'could not connect to server' } }]))
  assert.match(judge({ code: 1 }, 'rspec', db).why, /dependency outage/)
  assert.equal(settle(judge({ code: 1 }, 'rspec', db), false).outcome, 'infra')
  assert.equal(judge({ code: 1 }, 'rspec', parseReport('rspec', rspec([], 1))).outcome, 'collection')
  // An unreadable report, or one that contradicts the exit code, is inconclusive.
  assert.throws(() => parseReport('rspec', 'not json'))
  assert.equal(judge({ code: 1 }, 'rspec', null).outcome, 'inconclusive')
  assert.equal(judge({ code: 1 }, 'rspec', { tests: 3, failures: [] }).outcome, 'inconclusive')
  assert.equal(judge({ code: 0 }, 'rspec', { tests: 0, failures: [] }).outcome, 'no_tests')
  assert.equal(judge({ code: 0 }, 'exit', null).outcome, 'survived')
  assert.equal(judge({ code: 3 }, 'exit', null).recheck, true)
})

// Bun writes JUnit XML (`bun test --reporter=junit`); shape taken from bun 1.4's own output.
const BUN_XML = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="6" failures="4" skipped="1">
  <testsuite name="a.test.ts" file="a.test.ts" tests="6">
    <testcase name="passes" classname="" time="0" file="a.test.ts" line="2" assertions="1" />
    <testcase name="asserts" classname="" time="0" file="a.test.ts" line="3" assertions="1">
      <failure type="AssertionError" message="expect(received).toBe(expected)&#10;&#10;Expected: 2">AssertionError: expect(received).toBe(expected)</failure>
    </testcase>
    <testcase name="throws &amp; &quot;quotes&quot;" classname="" time="0" file="a.test.ts" line="4" assertions="0">
      <failure type="TypeError" message="null is not an object (evaluating &apos;null.x&apos;)">TypeError</failure>
    </testcase>
    <testcase name="slow" classname="" time="0.1" file="a.test.ts" line="5" assertions="0">
      <failure type="TimeoutError" message="test timed out" />
    </testcase>
    <testcase name="skipped" classname="" time="0" file="a.test.ts" line="6" assertions="0">
      <skipped />
    </testcase>
    <testsuite name="outer" file="a.test.ts" line="7" tests="1">
      <testsuite name="hooked" file="a.test.ts" line="7" tests="1">
        <testcase name="(unnamed)" classname="hooked &gt; outer" time="0" file="a.test.ts" assertions="0">
          <failure type="Error" message="hook boom">Error: hook boom</failure>
        </testcase>
      </testsuite>
    </testsuite>
  </testsuite>
</testsuites>
`

test('bun: the JUnit report is read by what failed, nested suites name the test, skipped tests count for nothing', () => {
  const report = parseReport('bun', BUN_XML)
  assert.equal(report.tests, 5)
  assert.deepEqual(report.failures.map(f => [f.name, f.kind]), [
    ['a.test.ts > asserts', 'assertion'],
    ['a.test.ts > throws & "quotes"', 'runtime'],
    ['a.test.ts > slow', 'timeout'],
    ['a.test.ts > outer > hooked > (unnamed)', 'setup'],
  ])
  assert.match(report.failures[1].message, /evaluating 'null\.x'/)
  assert.deepEqual(judge({ code: 1 }, 'bun', report), { outcome: 'killed', kill_kind: 'assertion' })
  assert.equal(judge({ code: 1 }, 'bun', parseReport('bun', BUN_XML.replace(/<testcase name="asserts"[\s\S]*?<\/testcase>/, ''))).recheck, true)
  assert.throws(() => parseReport('bun', '<html>not a report</html>'))
  assert.equal(detectAdapter('bun test --reporter=junit --reporter-outfile=$STORY_LOOP_REPORT src/a.test.ts'), 'bun')
  assert.equal(detectAdapter('bun test src/a.test.ts'), null, 'no report written: the adapter must be named')
})

const BUN = 'bun test --reporter=junit --reporter-outfile=$STORY_LOOP_REPORT'
const hasBun = spawnSync('bun', ['--version']).status === 0

test('bun: an assertion kill needs no clean recheck; the run is read from bun\'s own report', { skip: !hasBun && 'bun is not installed' }, () => {
  const { dir } = project({ 'calc.mjs': 'export const big = n => false\n' }, {
    'calc.mjs': 'export const big = n => n > 10\n',
    'calc.test.mjs': "import { test, expect } from 'bun:test'\nimport { big } from './calc.mjs'\ntest('big', () => { expect(big(11)).toBe(true); expect(big(10)).toBe(false) })\n",
  })
  const run = mutate(dir, '--test', `${BUN} ./calc.test.mjs`, 'calc.mjs')
  assert.equal(run.status, 0, run.stderr)
  const r = result(run.stdout)
  assert.equal(r.stats.adapter, 'bun')
  assert.ok(r.killed > 0)
  assert.equal(r.stats.rechecks, 0, 'an assertion failure is the mutant\'s doing; only exit-code and runtime kills are rechecked')
  assert.deepEqual(Object.values(load(dir).evidence.mutants.kill_kinds).filter(k => k !== 'assertion'), [])
})

test('bun: a baseline that fails because a test timed out names that test and says how to fix it', { skip: !hasBun && 'bun is not installed' }, () => {
  const { dir } = project({ 'calc.mjs': 'export const big = n => false\n' }, {
    'calc.mjs': 'export const big = n => n > 10\n',
    'calc.test.mjs': "import { test, expect } from 'bun:test'\nimport { big } from './calc.mjs'\ntest('big', () => { expect(big(11)).toBe(true) })\ntest('slow focus recheck', async () => { await new Promise(r => setTimeout(r, 400)) }, 50)\n",
  })
  const run = mutate(dir, '--test', `${BUN} ./calc.test.mjs`, 'calc.mjs')
  assert.equal(run.status, 1)
  assert.match(run.stderr, /timed out on unmutated code: calc\.test\.mjs > slow focus recheck/)
  assert.match(run.stderr, /Make it faster or raise the per-test timeout/)
  const logDir = join(dir, '.start-story', 'sc-1')
  const log = JSON.parse(readFileSync(join(logDir, readdirSync(logDir).find(f => f.startsWith('mutants-'))), 'utf8'))
  assert.deepEqual(log.failures, [{ name: 'calc.test.mjs > slow focus recheck', kind: 'timeout' }])
})

test('the disposable copy gets what .devloops worktree.entries lists, linked or copied, beside node_modules', () => {
  const { dir, git } = project({ 'calc.mjs': 'export const big = n => false\n' }, {
    'calc.mjs': 'export const big = n => n > 10\n',
    'check.mjs': "import { readFileSync } from 'node:fs'\nimport { big } from './calc.mjs'\nreadFileSync('db/geo.mmdb'); readFileSync('config/database.yml')\nif (!big(11) || big(10)) process.exit(1)\n",
    '.devloops': 'worktree:\n  entries:\n    - path: config/database.yml\n      mode: copy\n    - path: db/geo.mmdb\n      mode: link\n    - path: not/there\n      mode: link\n\ngates:\n  x: 1\n',
  })
  writeFileSync(join(dir, '.gitignore'), '.start-story/\nconfig/database.yml\ndb/geo.mmdb\n')
  git('commit', '-qam', 'ignore')
  mkdirSync(join(dir, 'config')); mkdirSync(join(dir, 'db'))
  writeFileSync(join(dir, 'config/database.yml'), 'test: {}\n'); writeFileSync(join(dir, 'db/geo.mmdb'), 'geo')
  const run = mutate(dir, '--adapter', 'exit', '--test', 'node check.mjs', 'calc.mjs')
  assert.equal(run.status, 0, run.stderr)
  assert.ok(result(run.stdout).killed > 0)
  assert.deepEqual(Object.values(load(dir).evidence.mutants.identity)[0].links, ['config/database.yml (copy)', 'db/geo.mmdb (link)', 'not/there (link)', 'node_modules (link)'])
})

test('a failing baseline names the untracked paths it could not provide', () => {
  const { dir } = project({ 'calc.mjs': 'export const big = n => false\n' }, {
    'calc.mjs': 'export const big = n => n > 10\n',
    '.devloops': 'worktree:\n  entries:\n    - path: db/geo.mmdb\n      mode: link\n',
  })
  const run = mutate(dir, '--adapter', 'exit', '--test', 'test -f db/geo.mmdb', 'calc.mjs')
  assert.equal(run.status, 1)
  assert.match(run.stderr, /not in this checkout, so not in the copy: db\/geo\.mmdb/)
})

test('a second run confirms a kill only when it is a kill itself, in the same test, failing the same way', () => {
  const fail = (name, kind, file = 'a.test.js') => ({ name, kind, file, message: '' })
  const first = { tests: 3, failures: [fail('checks', 'assertion')] }
  const exec = { code: 1 }
  const again = failures => ({ tests: 3, failures })
  // A true repeat.
  assert.equal(confirmKill('jest', first, exec, again([fail('checks', 'assertion')])).confirmed, true)
  // The same test failing another way (its setup filtered out): no confirmation.
  assert.equal(confirmKill('jest', first, exec, again([fail('checks', 'runtime')])).confirmed, false)
  // The same title in another file is another test.
  assert.equal(confirmKill('jest', first, exec, again([fail('checks', 'assertion', 'b.test.js')])).confirmed, false)
  // An unrelated failure.
  assert.equal(confirmKill('jest', first, exec, again([fail('other', 'assertion')])).confirmed, false)
  // A timeout or a signal, even with a partial report naming the same failure, and a missing or contradictory report.
  assert.equal(confirmKill('jest', first, { code: null, timedOut: true }, again([fail('checks', 'assertion')])).confirmed, false)
  assert.equal(confirmKill('jest', first, { code: null, signal: 'SIGKILL' }, again([fail('checks', 'assertion')])).confirmed, false)
  assert.equal(confirmKill('jest', first, exec, null).confirmed, false)
  assert.equal(confirmKill('jest', first, { code: 0 }, again([fail('checks', 'assertion')])).confirmed, false)
  // A narrowed run whose match carries no file cannot tell same-titled tests apart: run the whole command.
  const nameOnly = { tests: 2, failures: [{ name: 'checks', kind: 'assertion', file: null }] }
  const c = confirmKill('jest', nameOnly, exec, again([{ name: 'checks', kind: 'assertion', file: null }]), { narrowed: true })
  assert.deepEqual([c.confirmed, c.ambiguous], [false, true])
  assert.equal(confirmKill('jest', nameOnly, exec, again([{ name: 'checks', kind: 'assertion', file: null }])).confirmed, true, 'the whole command is the authority')
})

test('every report keeps the file a failed test is in, where the runner says', () => {
  const jest = parseReport('jest', JSON.stringify({ testResults: [{ name: '/r/a.test.js', status: 'failed', assertionResults: [{ fullName: 'checks', status: 'failed', failureMessages: ['expect(x).toBe(y)'] }] }] }))
  assert.equal(jest.failures[0].file, '/r/a.test.js')
  const rspec = parseReport('rspec', JSON.stringify({ examples: [{ full_description: 'checks', status: 'failed', file_path: './spec/a_spec.rb', exception: { class: 'RSpec::Expectations::ExpectationNotMetError', message: 'x' } }], summary: {} }))
  assert.equal(rspec.failures[0].file, './spec/a_spec.rb')
  const bun = parseReport('bun', '<testsuites><testsuite name="a.test.ts"><testcase name="checks" line="3"><failure type="AssertionError" message="x"/></testcase></testsuite></testsuites>')
  assert.equal(bun.failures[0].file, 'a.test.ts')
  const { dir } = project({ 'calc.mjs': 'export const big = n => false\n' }, { 'calc.mjs': 'export const big = n => n > 10\n', 'calc.test.mjs': "import { test } from 'node:test'\nimport assert from 'node:assert'\ntest('checks', () => assert.equal(1, 2))\n" }, { run: false })
  const report = join(dir, 'report.jsonl')
  const { NODE_TEST_CONTEXT: _child, ...env } = process.env
  spawnSync('sh', ['-c', `${NODE} calc.test.mjs`], { cwd: dir, env: { ...env, STORY_LOOP_REPORT: report, STORY_LOOP_NODE_REPORTER: fileURLToPath(new URL('../skills/story-loop/scripts/reporters/node-json.mjs', import.meta.url)) } })
  assert.match(parseReport('node', readFileSync(report, 'utf8')).failures[0].file, /calc\.test\.mjs$/)
})

test('failFast appends fail-fast flags for structured adapters without touching piped, exit or already-flagged commands', () => {
  assert.equal(failFast('rspec', 'bundle exec rspec spec/a_spec.rb'), 'bundle exec rspec spec/a_spec.rb --fail-fast')
  assert.equal(failFast('rspec', 'bundle exec rspec --fail-fast spec/a_spec.rb'), 'bundle exec rspec --fail-fast spec/a_spec.rb')
  assert.equal(failFast('jest', 'npx jest a.test.js'), 'npx jest a.test.js --bail')
  assert.equal(failFast('jest', 'npx jest --bail a.test.js'), 'npx jest --bail a.test.js')
  assert.equal(failFast('vitest', 'npx vitest run a.test.ts'), 'npx vitest run a.test.ts --bail 1')
  assert.equal(failFast('bun', 'bun test a.test.ts'), 'bun test a.test.ts --bail')
  assert.equal(failFast('node', 'node --test a.test.mjs'), 'node --test a.test.mjs')
  assert.equal(failFast('exit', 'npm test'), 'npm test')
  assert.equal(failFast('rspec', 'bundle exec rspec spec/a_spec.rb | tee out'), 'bundle exec rspec spec/a_spec.rb | tee out')
})
