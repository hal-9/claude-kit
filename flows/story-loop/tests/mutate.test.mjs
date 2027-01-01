import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync, readdirSync, symlinkSync, mkdirSync, mkdtempSync, existsSync, renameSync } from 'node:fs'
import { createRequire } from 'node:module'
import { spawn, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mutantsFor, changedLines, classify, mutantLimit } from '../skills/story-loop/scripts/mutate.mjs'
import { load, update, mutantsProblem, passProblem } from '../skills/story-loop/scripts/loop.mjs'
import { readEvents, diagDir } from '../skills/story-loop/scripts/diag.mjs'
import { repo, withRun } from './helpers.mjs'

const SCRIPT = fileURLToPath(new URL('../skills/story-loop/scripts/mutate.mjs', import.meta.url))

// A repo where calc.mjs changed against branch "base".
function fixture(source, check) {
  const r = repo()
  writeFileSync(join(r.dir, 'calc.mjs'), 'export const big = n => false\n')
  writeFileSync(join(r.dir, 'check.mjs'), check)
  r.git('add', '.'); r.git('commit', '-qm', 'base'); r.git('branch', 'base')
  writeFileSync(join(r.dir, 'calc.mjs'), source)
  r.git('commit', '-qam', 'change')
  return r
}
const mutate = (dir, ...args) => spawnSync('node', [SCRIPT, '--adapter', 'exit', '--base', 'base', ...args], { cwd: dir, encoding: 'utf8' })
const result = stdout => JSON.parse(stdout.match(/RESULT (.*)/)[1])

test('mutantsFor breaks one thing per variant and leaves comments alone', () => {
  assert.deepEqual(mutantsFor('  return a >= 10 && b', '.js'), ['  return a > 10 && b', '  return a >= 10 || b', '  return a >= 11 && b', '  return undefined'])
  assert.deepEqual(mutantsFor('if (a === b) x()', '.js'), ['if (a !== b) x()'])
  assert.ok(mutantsFor('  return nil unless user.present?', '.rb').includes('  return nil if user.present?'))
  assert.deepEqual(mutantsFor('  # if x == 1', '.rb'), [])
  assert.deepEqual(mutantsFor('x == 1', '.haml'), [])
})

test('a call no test checks is deleted, a returned value replaced, a condition negated, arithmetic swapped', () => {
  assert.deepEqual(mutantsFor('    authorize! :manage, order', '.rb'), ['    nil'])
  assert.deepEqual(mutantsFor('    order.update!(params)', '.rb'), ['    nil'])
  assert.deepEqual(mutantsFor('    return user', '.rb'), ['    return nil'])
  assert.deepEqual(mutantsFor('    total = price * qty', '.rb'), ['    total = price / qty'])
  assert.deepEqual(mutantsFor('  await sendMail(user);', '.js'), ['  '])
  assert.deepEqual(mutantsFor('  if (user.admin) {', '.js'), ['  if (!(user.admin)) {'])
  for (const line of ['    items.each do |x|', '    end', '    x = y', '    @user = User.find(id)']) assert.deepEqual(mutantsFor(line, '.rb'), [], line)
})

const BANNER = "export const banner = flags => flags.new_checkout ? 'Try the new checkout' : ''"

test('a JS/TS conditional expression is forced each way, and nothing else with a question mark is', () => {
  for (const ext of ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs']) assert.deepEqual(mutantsFor(BANNER, ext), [
    "export const banner = flags => flags.new_checkout || true ? 'Try the new checkout' : ''",
    "export const banner = flags => flags.new_checkout && false ? 'Try the new checkout' : ''",
  ], ext)
  assert.deepEqual(mutantsFor('  return a > 1 ? x : y', '.js'), ['  return a >= 1 ? x : y', '  return a > 2 ? x : y', '  return a > 1 || true ? x : y', '  return a > 1 && false ? x : y', '  return undefined'])
  assert.deepEqual(mutantsFor('const v = a || b ? x : y', '.js'), ['const v = a && b ? x : y', 'const v = a || b || true ? x : y', 'const v = a || b && false ? x : y'])
  assert.deepEqual(mutantsFor('  ? x', '.js'), ['  || true ? x', '  && false ? x'])
  for (const [line, ext] of [['const v = a?.b', '.js'], ['const v = a ?? b', '.js'], ['const f = (x?: string) => x', '.ts'], ['const v = b // c ? d : e', '.js'], ['const v = b /* c ? d : e */', '.js'], ['  /* c ? d : e', '.js'], ['v = a ? b : c', '.rb']]) assert.deepEqual(mutantsFor(line, ext), [], line)
  assert.deepEqual(mutantsFor('const v = /* c ? d : e */ a ? x : y', '.js'), ['const v = /* c ? d : e */ a || true ? x : y', 'const v = /* c ? d : e */ a && false ? x : y'])
  assert.deepEqual(mutantsFor('v = a > b /* c */', '.js'), ['v = a >= b /* c */'])
  assert.deepEqual(mutantsFor('const v = /\\/*/.test(s) ? x : y', '.js'), ['const v = /\\/*/.test(s) || true ? x : y', 'const v = /\\/*/.test(s) && false ? x : y'])
})

test('a JS/TS constant that is one regex literal is made to match nothing and everything', () => {
  for (const ext of ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs']) assert.deepEqual(mutantsFor('const STYLE = /\\.css$/i', ext), ['const STYLE = /(?!)/i', 'const STYLE = /(?:)/i'], ext)
  for (const [prefix, regex, suffix] of [
    ['const X = ', '/a/', ''], ['export const X = ', '/a/', ''], ['let x = ', '/a/', ''], ['var x = ', '/a/', ''], ['  const X = ', '/a/', ''], ['const X = ', '/a/', ';'],
    ['const SLASH = ', '/[/]/', ''], ['const URL = ', '/https?:\\/\\//', ''],
  ]) assert.deepEqual(mutantsFor(`${prefix}${regex}${suffix}`, '.js'), [`${prefix}/(?!)/${suffix}`, `${prefix}/(?:)/${suffix}`], regex + prefix + suffix)
  assert.deepEqual(mutantsFor('const YEAR = /\\d{4}/', '.js'), ['const YEAR = /\\d{5}/', 'const YEAR = /(?!)/', 'const YEAR = /(?:)/'])
  assert.deepEqual(mutantsFor('const X = /(?:)/', '.js'), ['const X = /(?!)/'])
  assert.deepEqual(mutantsFor('const v = a / b / c', '.js'), ['const v = a * b / c'])
  assert.deepEqual(mutantsFor('const re = cond || /a/', '.js'), ['const re = cond && /a/'])
  for (const [line, ext] of [['const ok = /a/.test(s)', '.js'], ['const re = f(/a/)', '.js'], ['const a = /x/, b = y', '.js'], ['const A: RegExp = /x/', '.ts'], ['const A = /x/ // note', '.js'], ['// const X = /a/', '.js'], ['const a = /* x */', '.js'], ['X = /a/', '.rb'], ['const X = /a/', '.rb']]) assert.deepEqual(mutantsFor(line, ext), [], line)
})

test('changedLines reads new-file line numbers from a -U0 diff', () => {
  assert.deepEqual(changedLines('@@ -3 +3,2 @@\n+a\n+b\n@@ -9,2 +10 @@\n+c\n@@ -20,3 +20,0 @@\n'), [3, 4, 10])
})

test('only a real test failure is a kill', () => {
  assert.equal(classify({ code: 1 }), 'killed')
  assert.equal(classify({ code: 0 }), 'survived')
  assert.equal(classify({ code: null, timedOut: true }), 'timeout')
  assert.equal(classify({ code: 127 }), 'infra')
  assert.equal(classify({ error: new Error('spawn') }), 'infra')
  assert.equal(classify({ code: null, signal: 'SIGSEGV' }), 'inconclusive')
  assert.equal(classify({ code: 143 }), 'inconclusive') // SIGTERM as a shell reports it
})

test('a weak test lets a boundary mutant survive; the checkout is untouched and the result is evidence', () => {
  const source = 'export const big = n => n > 10\n'
  const { dir } = fixture(source, "import { big } from './calc.mjs'\nif (!big(11) || big(5)) process.exit(1)\n")
  withRun(dir, { base: 'base' })
  const run = mutate(dir, '--test', 'node check.mjs', 'calc.mjs')
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /SURVIVED calc\.mjs:1 .*n > 10\s+->\s+.*n >= 10/)
  assert.deepEqual([result(run.stdout).killed, result(run.stdout).survived, result(run.stdout).total], [1, 1, 2])
  assert.equal(readFileSync(join(dir, 'calc.mjs'), 'utf8'), source)
  const mutants = load(dir).evidence.mutants
  assert.equal(mutants.killed, 1)
  assert.equal(mutants.tree, spawnSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: dir, encoding: 'utf8' }).stdout.trim())
  assert.equal(readdirSync(tmpdir()).filter(n => n.startsWith(`story-loop-mut-${run.pid}`)).length, 0)
})

test('a ternary is killed only by a check of both branches', () => {
  const run = states => {
    const { dir } = fixture(`${BANNER}\n`, `import { banner } from './calc.mjs'\nif (${states}) process.exit(1)\n`)
    withRun(dir, { base: 'base' })
    const r = mutate(dir, '--test', 'node check.mjs', 'calc.mjs')
    assert.equal(r.status, 0, r.stderr)
    const { killed, survived, total } = result(r.stdout)
    return { stdout: r.stdout, counts: [killed, survived, total] }
  }
  const on = "banner({ new_checkout: true }) !== 'Try the new checkout'"
  assert.deepEqual(run(`${on} || banner({ new_checkout: false }) !== ''`).counts, [2, 0, 2])
  const weak = run(on)
  assert.deepEqual(weak.counts, [1, 1, 2])
  assert.match(weak.stdout, /SURVIVED calc\.mjs:1 .*\|\| true \?/)
})

test('a regex constant is killed only by a name it must match and one it must refuse', () => {
  const run = cond => {
    const { dir } = fixture('export const STYLE = /\\.css$/i\n', `import { STYLE } from './calc.mjs'\nif (${cond}) process.exit(1)\n`)
    withRun(dir, { base: 'base' })
    const r = mutate(dir, '--test', 'node check.mjs', 'calc.mjs')
    assert.equal(r.status, 0, r.stderr)
    const { killed, survived, total } = result(r.stdout)
    return { stdout: r.stdout, counts: [killed, survived, total] }
  }
  const matches = "!STYLE.test('a.css')", refuses = "STYLE.test('a.mjs')"
  assert.deepEqual(run(`${matches} || ${refuses}`).counts, [2, 0, 2])
  const onlyMatches = run(matches)
  assert.deepEqual(onlyMatches.counts, [1, 1, 2])
  assert.match(onlyMatches.stdout, /SURVIVED calc\.mjs:1 .*->.*\/\(\?:\)\/i/)
  const onlyRefuses = run(refuses)
  assert.deepEqual(onlyRefuses.counts, [1, 1, 2])
  assert.match(onlyRefuses.stdout, /SURVIVED calc\.mjs:1 .*->.*\/\(\?!\)\/i/)
})

test('--jobs runs mutants side by side in separate copies and reports exactly what one slot would', () => {
  const source = 'export const big = n => n > 10 && n < 100\nexport const small = n => n <= 3 || n === 7\n'
  const probe = mkdtempSync(join(tmpdir(), 'sl-slots-'))
  // Each run says which slot it is and how many runs were going at that moment.
  const check = `import { big, small } from './calc.mjs'
import { writeFileSync, readdirSync, rmSync, appendFileSync } from 'node:fs'
const me = ${JSON.stringify(probe)} + '/running-' + process.env.STORY_LOOP_SLOT
writeFileSync(me, '')
await new Promise(r => setTimeout(r, 250))
appendFileSync(${JSON.stringify(probe)} + '/log', process.env.STORY_LOOP_SLOT + ':' + JSON.stringify(process.env.TEST_ENV_NUMBER) + ':' + readdirSync(${JSON.stringify(probe)}).filter(n => n.startsWith('running-')).length + '\\n')
rmSync(me)
if (!big(11) || big(5) || !small(2) || small(5)) process.exit(1)
`
  const { dir } = fixture(source, check)
  const serial = mutate(dir, '--test', 'node check.mjs', 'calc.mjs')
  assert.equal(serial.status, 0, serial.stderr)
  writeFileSync(join(probe, 'log'), '')
  const parallel = mutate(dir, '--test', 'node check.mjs', '--jobs', '3', 'calc.mjs')
  assert.equal(parallel.status, 0, parallel.stderr)
  const lines = out => out.split('\n').filter(l => /^(killed|SURVIVED|invalid|timeout|not run)/.test(l)).join('\n')
  assert.equal(lines(parallel.stdout), lines(serial.stdout), 'same mutants, same outcomes, same order')
  // The same outcomes; how they were run (slots, process counts, time) differs by design.
  const outcome = out => { const { stats, ...rest } = result(out); return rest }
  assert.deepEqual(outcome(parallel.stdout), outcome(serial.stdout))

  const seen = readFileSync(join(probe, 'log'), 'utf8').trim().split('\n').map(l => l.split(':'))
  assert.deepEqual([...new Set(seen.map(([slot]) => slot))].sort(), ['1', '2', '3'], 'every slot ran')
  assert.ok(seen.some(([, , running]) => Number(running) > 1), 'runs overlapped')
  assert.deepEqual([...new Set(seen.map(([slot, env]) => `${slot}=${env}`))].sort(), ['1=""', '2="2"', '3="3"'], 'TEST_ENV_NUMBER in the parallel_tests convention')
  assert.equal(readFileSync(join(dir, 'calc.mjs'), 'utf8'), source)
  assert.equal(readdirSync(tmpdir()).filter(n => n.startsWith(`story-loop-mut-${parallel.pid}`)).length, 0, 'every slot copy removed')
})

test('--jobs: a slot that cannot run green next to the others stops the call before any mutant counts', () => {
  const { dir } = fixture('export const big = n => n > 10\n', "if (process.env.STORY_LOOP_SLOT === '2') process.exit(1)\n")
  withRun(dir, { base: 'base' })
  const run = mutate(dir, '--test', 'node check.mjs', '--jobs', '2', 'calc.mjs')
  assert.notEqual(run.status, 0)
  assert.match(run.stderr, /fails on unmutated code.*--jobs 1/s)
  assert.equal(load(dir).evidence?.mutants, undefined, 'no evidence from a run whose slots disagree')
  for (const bad of ['0', '2.5', '9'])
    assert.match(mutate(dir, '--test', 'node check.mjs', '--jobs', bad, 'calc.mjs').stderr, /--jobs/)
})

test('the lane sets the budget: light mutates up to 25 front-end mutants, heavy has no cap, a changed lane needs a new run', async () => {
  const { passProblem } = await import('../skills/story-loop/scripts/loop.mjs')
  const { LANE } = await import('./helpers.mjs')
  // 8 lines, each with several operators: more than 25 mutants.
  const source = 'export const big = n => n > 10 && n < 100\nexport const a = n => n >= 2 || n === 7\nexport const b = n => n <= 3 && n !== 9\nexport const c = n => n < 5 || true\nexport const d = n => n > 20 && n < 200\nexport const e = n => n >= 4 || n === 8\nexport const f = n => n <= 6 && n !== 11\nexport const g = n => n < 12 || true\n'
  const r = fixture(source, "import { big } from './calc.mjs'\nif (!big(11)) process.exit(1)\n")
  writeFileSync(join(r.dir, 'model.rb'), 'def big(n) = n > 10\n'); r.git('add', '.'); r.git('commit', '-qm', 'ruby too')
  const { dir } = r

  withRun(dir, { base: 'base', lane: { ...LANE, lane: 'light' } })
  const light = mutate(dir, '--test', 'node check.mjs', 'calc.mjs', 'model.rb')
  assert.equal(light.status, 0, light.stderr)
  const l = result(light.stdout)
  assert.equal(l.killed + l.survived + l.invalid + l.unverified + l.timeout, 25, 'light runs 25')
  assert.ok(l.skipped > 0, 'the rest is visible as not run')
  assert.match(light.stdout, /skip model\.rb \(the light lane mutates/)
  const m = load(dir).evidence.mutants
  assert.deepEqual([m.lane, m.lane_skipped, m.scope], ['light', ['model.rb'], ['calc.mjs']])
  assert.doesNotMatch(passProblem(dir, load(dir), 'test_review') ?? '', /not mutated: model\.rb/, 'a file the lane leaves out does not block')

  // The story is re-signed as standard: the light results say nothing about it.
  update(dir, run => ({ ...run, lane: { ...LANE, lane: 'standard' } }))
  assert.match(passProblem(dir, load(dir), 'test_review'), /ran under the light lane, the story is now standard/)

  update(dir, run => ({ ...run, lane: { ...LANE, lane: 'heavy' }, evidence: {} }))
  const heavy = mutate(dir, '--test', 'node check.mjs', 'calc.mjs', 'model.rb')
  assert.equal(heavy.status, 0, heavy.stderr)
  assert.equal(result(heavy.stdout).skipped, 0, 'heavy runs every mutant')
  assert.ok(result(heavy.stdout).total > 25)
  assert.deepEqual(load(dir).evidence.mutants.lane_skipped, [])
})

test('a light call with more than 10 and fewer than 25 mutants leaves none out', async () => {
  const { LANE } = await import('./helpers.mjs')
  const source = 'export const big = n => n > 10 && n < 100\nexport const a = n => n >= 2 || n === 7\nexport const b = n => n <= 3 && n !== 9\nexport const c = n => n < 5 || true\n'
  const { dir } = fixture(source, "import { big } from './calc.mjs'\nif (!big(11)) process.exit(1)\n")
  withRun(dir, { base: 'base', lane: { ...LANE, lane: 'light' } })
  const run = mutate(dir, '--test', 'node check.mjs', 'calc.mjs')
  assert.equal(run.status, 0, run.stderr)
  const r = result(run.stdout)
  assert.equal(r.skipped, 0, 'none left out')
  assert.ok(r.total > 10 && r.total < 25, `fixture out of range: ${r.total}`)
})

test('an import-only test gets no kill credit from unparsable mutants', () => {
  const { dir } = fixture('export const same = (a, b) => a === b && 10\n', "import './calc.mjs'\n")
  const run = mutate(dir, '--test', 'node check.mjs', 'calc.mjs')
  assert.equal(run.status, 0, run.stderr)
  const r = result(run.stdout)
  assert.equal(r.killed, 0)
  assert.equal(r.survived, r.total - r.invalid)
})

test('timeouts and a missing test command are inconclusive, never kills', () => {
  const { dir } = fixture('export const big = n => n > 10\n', "import { big } from './calc.mjs'\nif (big(10)) setInterval(() => {}, 1000)\n")
  const run = mutate(dir, '--test', 'node check.mjs', '--timeout', '2', 'calc.mjs')
  assert.equal(run.status, 0, run.stderr)
  assert.ok(result(run.stdout).timeout >= 1)
  assert.equal(result(run.stdout).killed + result(run.stdout).timeout + result(run.stdout).survived, result(run.stdout).total)
  assert.match(run.stdout, /the test run timed out after 2 s/)
  writeFileSync(join(dir, 'plan.json'), JSON.stringify([{ test: 'node check.mjs', files: ['calc.mjs'], timeout: 2 }]))
  assert.match(mutate(dir, '--plan', 'plan.json').stdout, /the test run timed out after 2 s/)
  const missing = mutate(dir, '--test', 'definitely-not-a-command-xyz', 'calc.mjs')
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /fails on unmutated code.*infra/s)
})

test('a confirming run that fails but hits the limit confirms no kill', () => {
  // `n > 11` exits 1 at once; run again it exits 1 too, but a child in its process group holds stdout open past the limit.
  const marker = JSON.stringify(join(mkdtempSync(join(tmpdir(), 'sl-held-')), 'failed-once'))
  const { dir } = fixture('export const big = n => n > 10\n', `import { big } from './calc.mjs'
import { existsSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
if (!big(11)) {
  if (existsSync(${marker})) spawn('sleep', ['30'], { stdio: ['ignore', 'inherit', 'ignore'] })
  writeFileSync(${marker}, '')
  process.exit(1)
}
`)
  const run = mutate(dir, '--test', 'node check.mjs', '--timeout', '2', 'calc.mjs')
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /^unclear .*n > 11 .*the second run timed out after 2 s/m)
  const { killed, inconclusive, survived } = result(run.stdout)
  assert.deepEqual([killed, inconclusive, survived], [0, 1, 1])
})

// Each call waits for a 30 s limit: side by side they cost one wait, not two.
describe('the limit of a hanging mutant', { concurrency: 2 }, () => {
  // spawn's timeout sends SIGTERM, not SIGKILL: the script then kills the hanging child and removes its copy.
  const hanging = (dir, ...args) => new Promise((done, failed) => {
    const child = spawn('node', [SCRIPT, '--adapter', 'exit', '--base', 'base', '--jobs', '2', ...args], { cwd: dir, timeout: 90000 })
    let stdout = '', stderr = ''
    child.stdout.on('data', d => { stdout += d }); child.stderr.on('data', d => { stderr += d })
    child.on('error', failed); child.on('close', status => done({ status, stdout, stderr: `exit ${status} (143: stopped after 90 s)\n${stderr}` }))
  })

  test('with no --timeout a hanging mutant is limited by the clean baseline, in its confirming run too', async () => {
    // `n >= 10` hangs at once; `n > 11` fails once and hangs when run again. --jobs 2 passes both limits side by side.
    const marker = JSON.stringify(join(mkdtempSync(join(tmpdir(), 'sl-hang-')), 'failed-once'))
    const { dir } = fixture('export const big = n => n > 10\n', `import { big } from './calc.mjs'
import { existsSync, writeFileSync } from 'node:fs'
if (big(10)) setInterval(() => {}, 1000)
else if (!big(11)) {
  if (existsSync(${marker})) setInterval(() => {}, 1000)
  else { writeFileSync(${marker}, ''); process.exit(1) }
}
`)
    withRun(dir, { base: 'base' })
    const run = await hanging(dir, '--test', 'node check.mjs', 'calc.mjs')
    assert.equal(run.status, 0, run.stderr)
    const { timeout, inconclusive } = result(run.stdout)
    assert.deepEqual([timeout, inconclusive], [1, 1])
    assert.match(run.stdout, /^timeout .*the test run timed out after 30 s/m)
    assert.match(run.stdout, /^unclear .*the second run timed out after 30 s/m)
    assert.deepEqual(Object.values(load(dir).evidence.mutants.identity).map(i => i.timeout_s), [300])
  })

  test('a second plan entry on the same command gets the limit from the shared baseline, the first keeps its own', async () => {
    const r = fixture('export const big = n => n > 10\n', "import { big } from './calc.mjs'\nimport { large } from './other.mjs'\nif (big(10) || large(10)) setInterval(() => {}, 1000)\n")
    writeFileSync(join(r.dir, 'other.mjs'), 'export const large = n => n > 10\n')
    r.git('add', '.'); r.git('commit', '-qm', 'other')
    writeFileSync(join(r.dir, 'plan.json'), JSON.stringify([{ test: 'node check.mjs', files: ['calc.mjs'], timeout: 31 }, { test: 'node check.mjs', files: ['other.mjs'] }]))
    const run = await hanging(r.dir, '--plan', 'plan.json')
    assert.equal(run.status, 0, run.stderr)
    const { timeout, survived, total } = result(run.stdout)
    assert.deepEqual([timeout, survived, total], [2, 2, 4])
    assert.match(run.stdout, /^timeout +calc\.mjs:1 .*timed out after 31 s/m)
    assert.match(run.stdout, /^timeout +other\.mjs:1 .*timed out after 30 s/m)
  })
})

test('the derived mutant limit is 3 times the baseline, rounded up to whole seconds, from 30 to 300', () => {
  assert.deepEqual([1000, 20000, 20001, 200000].map(mutantLimit), [30, 60, 61, 300])
})

test('over-budget mutants and unsupported files stay visible', () => {
  const { dir } = fixture('export const big = n => n > 10 && n < 99\n', "import { big } from './calc.mjs'\nif (!big(11)) process.exit(1)\n")
  writeFileSync(join(dir, 'page.haml'), '%p x == 1\n')
  spawnSync('git', ['add', '.'], { cwd: dir }); spawnSync('git', ['commit', '-qm', 'haml'], { cwd: dir })
  const run = mutate(dir, '--test', 'node check.mjs', '--max', '1', 'calc.mjs', 'page.haml')
  const r = result(run.stdout)
  assert.equal(r.total, 1)
  assert.ok(r.skipped >= 1)
  assert.deepEqual(r.unsupported, ['page.haml'])
})

for (const signal of ['SIGTERM', 'SIGKILL']) {
  test(`${signal} mid-run never changes the checkout`, async () => {
    const source = 'export const big = n => n > 10\n'
    const { dir, git } = fixture(source, "import { big } from './calc.mjs'\nsetTimeout(() => { if (!big(11)) process.exit(1) }, 3000)\n")
    const child = spawn('node', [SCRIPT, '--adapter', 'exit', '--base', 'base', '--test', 'node check.mjs', 'calc.mjs'], { cwd: dir })
    await new Promise(ok => setTimeout(ok, 4500)) // baseline done, first mutant running
    child.kill(signal)
    await new Promise(ok => child.on('close', ok))
    assert.equal(readFileSync(join(dir, 'calc.mjs'), 'utf8'), source)
    assert.equal(git('status', '--porcelain'), '')
    if (signal === 'SIGTERM') assert.equal(readdirSync(tmpdir()).filter(n => n.startsWith(`story-loop-mut-${child.pid}-`)).length, 0)
    else {
      // the next run removes what a hard kill left behind
      mutate(dir, '--test', 'node -e 0', 'calc.mjs')
      assert.equal(readdirSync(tmpdir()).filter(n => n.startsWith(`story-loop-mut-${child.pid}-`)).length, 0)
    }
  })
}

// ---- regressions from the 0.7.0 reliability review ------------------------------
const LOOP = fileURLToPath(new URL('../skills/story-loop/scripts/loop.mjs', import.meta.url))
const WEAK = "import { big } from './calc.mjs'\nif (!big(11) || big(5)) process.exit(1)\n"

test('H06: a changed source file left out of the call, and a surviving mutant, block test review until decided', () => {
  const { dir, git } = fixture('export const big = n => n > 10\n', WEAK)
  writeFileSync(join(dir, 'other.mjs'), 'export const small = n => n < 3\n')
  writeFileSync(join(dir, 'notes.md'), 'docs\n')
  git('add', '.'); git('commit', '-qm', 'second file')
  withRun(dir, { base: 'base' })
  const run = mutate(dir, '--test', 'node check.mjs', 'calc.mjs')
  assert.match(run.stdout, /Changed source files not mutated in this call: other\.mjs/)
  assert.match(run.stdout, /cannot mutate.*notes\.md/)
  let m = load(dir).evidence.mutants
  assert.deepEqual([m.scope, m.covered, m.outside], [['calc.mjs', 'other.mjs'], ['calc.mjs'], ['notes.md']])
  assert.match(mutantsProblem(m), /changed source files were not mutated: other\.mjs/)
  assert.equal(mutate(dir, '--test', 'node check.mjs', 'other.mjs').status, 0)
  m = load(dir).evidence.mutants
  assert.deepEqual(m.covered, ['calc.mjs', 'other.mjs'])
  const survivors = Object.entries(m.outcomes).filter(([, o]) => o === 'survived').map(([id]) => id)
  assert.ok(survivors.length >= 2) // nothing tests other.mjs at all
  assert.match(mutantsProblem(m), new RegExp(`${survivors.length} mutants need a decision`))
  const cli = (...args) => spawnSync('node', [LOOP, ...args], { cwd: dir, encoding: 'utf8' })
  assert.match(cli('mutant', 'accept', 'no-such-id', 'x').stderr, /neither a mutant id nor a changed source file/)
  for (const id of survivors) assert.equal(cli('mutant', 'accept', id, 'equivalent: the caller never passes the boundary value').status, 0)
  m = load(dir).evidence.mutants
  assert.equal(mutantsProblem(m), null)
  assert.equal(m.survived, survivors.length, 'an accepted mutant is still a survivor, not a kill')
})

// A repo where pad<ext> changed to a line whose only mutant no longer parses, with a "test"
// that stands in for any runner that only loads the file: it fails exactly then.
function unparsable(ext) {
  const r = repo()
  const file = `pad${ext}`
  writeFileSync(join(r.dir, 'load.cjs'), `if (/"\\\\[1-9]"/.test(require('fs').readFileSync(${JSON.stringify(file)}, 'utf8'))) { console.error('SyntaxError: octal escape'); process.exit(1) }\n`)
  writeFileSync(join(r.dir, file), 'export const padding = ""\n')
  r.git('add', '.'); r.git('commit', '-qm', 'base'); r.git('branch', 'base')
  writeFileSync(join(r.dir, file), 'export const padding = "\\0"\n')
  r.git('commit', '-qam', 'change')
  withRun(r.dir, { base: 'base' })
  return { ...r, file }
}
// The compiler-present branch needs a typescript package. story-loop has no dependencies, so it
// comes from wherever these tests run, or from STORY_LOOP_TEST_NODE_MODULES=<a node_modules with typescript>.
// A TypeScript without transpileModule (7.x, the native compiler) is not one this checker can use.
let typescript = null
let unusable = null
for (const from of [import.meta.url, process.env.STORY_LOOP_TEST_NODE_MODULES && join(process.env.STORY_LOOP_TEST_NODE_MODULES, 'x.js')].filter(Boolean)) {
  try {
    const found = createRequire(from).resolve('typescript/package.json')
    if (typeof createRequire(from)('typescript').transpileModule === 'function') typescript ??= found
    else unusable = createRequire(from)('typescript/package.json').version
  } catch {}
}

for (const ext of ['.ts', '.tsx', '.jsx']) {
  test(`H07: without a compiler, an unparsable ${ext} mutant that fails the tests is unverified, not a kill`, () => {
    const { dir, file } = unparsable(ext)
    // nothing can tell a parse error from a caught change
    const run = mutate(dir, '--test', 'node load.cjs', file)
    assert.equal(run.status, 0, run.stderr)
    assert.deepEqual([result(run.stdout).killed, result(run.stdout).valid, result(run.stdout).unverified], [0, 0, 1])
    assert.match(mutantsProblem(load(dir).evidence.mutants), /no valid mutant ran/)
  })
  // Its own test, so a machine without typescript reports a skip instead of a pass that checked nothing.
  test(`H07: with the project's typescript, an unparsable ${ext} mutant is recognised as invalid code`, t => {
    // The release environment sets STORY_LOOP_REQUIRE_TYPESCRIPT=1: there a missing compiler is a failure, not a skip.
    if (!typescript && process.env.STORY_LOOP_REQUIRE_TYPESCRIPT === '1') assert.fail(`STORY_LOOP_REQUIRE_TYPESCRIPT=1, but no usable typescript was found${unusable ? ` (${unusable} has no transpileModule)` : ''}`)
    if (!typescript) return t.skip(`${unusable ? `typescript ${unusable} has no transpileModule` : 'typescript is not installed here'}; set STORY_LOOP_TEST_NODE_MODULES=<a node_modules with typescript 5.x> to run this branch`)
    const { dir, file } = unparsable(ext)
    mkdirSync(join(dir, 'node_modules'))
    symlinkSync(join(typescript, '..'), join(dir, 'node_modules', 'typescript'))
    const run = mutate(dir, '--test', 'node load.cjs', file)
    assert.equal(run.status, 0, run.stderr)
    assert.deepEqual([result(run.stdout).killed, result(run.stdout).invalid, result(run.stdout).unverified], [0, 1, 0])
  })
}

test('a TypeScript without transpileModule (7.x) is no checker: the mutant is unverified, the run does not crash', () => {
  const { dir, file } = unparsable('.ts')
  mkdirSync(join(dir, 'node_modules', 'typescript'), { recursive: true })
  writeFileSync(join(dir, 'node_modules', 'typescript', 'package.json'), '{"name":"typescript","version":"7.0.0","main":"index.js"}')
  writeFileSync(join(dir, 'node_modules', 'typescript', 'index.js'), 'module.exports = { version: "7.0.0" }\n')
  const run = mutate(dir, '--test', 'node load.cjs', file)
  assert.equal(run.status, 0, run.stderr)
  assert.deepEqual([result(run.stdout).killed, result(run.stdout).unverified], [0, 1])
})

test('H08: a test run that dies of a signal behind a shell is inconclusive, not a kill', () => {
  // The runner is the shell's child here, so the signal reaches us as exit code 143.
  const { dir } = fixture('export const big = n => n > 10\n', "import { big } from './calc.mjs'\nif (!big(11) || big(10)) process.kill(process.pid, 'SIGTERM')\n")
  withRun(dir, { base: 'base' })
  const run = mutate(dir, '--test', 'node check.mjs && true', 'calc.mjs')
  assert.equal(run.status, 0, run.stderr)
  const r = result(run.stdout)
  assert.equal(r.killed, 0)
  assert.ok(r.inconclusive >= 1)
  assert.match(mutantsProblem(load(dir).evidence.mutants), /inconclusive/)
})

test('H09: a source symlink that leaves the disposable copy is never written through', () => {
  for (const escape of ['absolute', 'relative']) {
    const source = 'export const big = n => n > 10\n'
    const { dir, git } = fixture(source, WEAK)
    const outside = join(mkdtempSync(join(tmpdir(), 'sl-shared-')), 'shared.mjs')
    writeFileSync(outside, source)
    // absolute: into the real checkout; relative: up and out of the repository
    symlinkSync(escape === 'absolute' ? join(dir, 'calc.mjs') : join('..', '..', '..', '..', '..', '..', '..', '..', outside), join(dir, 'link.mjs'))
    git('add', 'link.mjs'); git('commit', '-qm', 'link')
    const run = mutate(dir, '--test', 'node check.mjs', 'link.mjs')
    assert.equal(run.status, 0, run.stderr)
    assert.match(run.stdout, /skip link\.mjs \(it resolves outside the disposable copy/)
    assert.deepEqual([result(run.stdout).total, result(run.stdout).unsupported], [0, ['link.mjs']])
    assert.equal(readFileSync(join(dir, 'calc.mjs'), 'utf8'), source)
    assert.equal(readFileSync(outside, 'utf8'), source)
    assert.equal(git('status', '--porcelain'), '')
  }
})

test('H19: a retry on the same code replaces the earlier outcome of each mutant; the first log stays', () => {
  const { dir } = fixture('export const big = n => n > 10\n', WEAK)
  withRun(dir, { base: 'base' })
  const flag = join(mkdtempSync(join(tmpdir(), 'sl-flag-')), 'baseline-done')
  // first call: the baseline passes, then the "infrastructure" is down for every mutant
  const first = mutate(dir, '--test', `if [ -f ${flag} ]; then exit 127; fi; touch ${flag}`, 'calc.mjs')
  assert.equal(first.status, 0, first.stderr)
  let m = load(dir).evidence.mutants
  assert.deepEqual([m.infra, m.valid, m.total], [2, 0, 2])
  assert.match(mutantsProblem(m), /inconclusive/)
  // the cause is fixed and the same mutants run again
  assert.equal(mutate(dir, '--test', 'node check.mjs', 'calc.mjs').status, 0)
  m = load(dir).evidence.mutants
  assert.deepEqual([m.infra, m.killed, m.survived, m.total], [0, 1, 1, 2], 'no failure carried over, no mutant counted twice')
  assert.doesNotMatch(mutantsProblem(m), /inconclusive/)
  assert.equal(m.logs.length, 2)
  assert.ok(m.logs.every(log => existsSync(log)))
  assert.equal(JSON.parse(readFileSync(m.logs[0], 'utf8')).infra, 2, 'the first attempt is kept as history')
})

// ---- regressions from the 0.8.0 review -------------------------------------------

// Tests that take a moment, so there is time to change the run while the mutants are out.
const SLOW = "import { big } from './calc.mjs'\nsetTimeout(() => { if (!big(11) || big(5)) process.exit(1) }, 700)\n"
const wait = ms => new Promise(ok => setTimeout(ok, ms))
const storyDir = (dir, story = 'sc-1') => join(dir, '.start-story', story)
const logs = (dir, story) => readdirSync(storyDir(dir, story)).filter(n => /^mutants-.*\.json$/.test(n)).map(n => JSON.parse(readFileSync(join(storyDir(dir, story), n), 'utf8')))
// Starts mutate.mjs and resolves `started` once it is listed in the run (its baseline is about to run).
function background(dir, { inRun = true } = {}) {
  const child = spawn('node', [SCRIPT, '--adapter', 'exit', '--base', 'base', '--test', 'node check.mjs', 'calc.mjs'], { cwd: dir })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const closed = new Promise(ok => child.on('close', (code, signal) => ok({ code, signal, stderr })))
  const started = (async () => {
    for (let i = 0; inRun && i < 100 && !Object.keys(load(dir).ops ?? {}).length; i++) await wait(30)
    await wait(200)
  })()
  return { child, closed, started }
}

test('R2: mutants that finish after their run was replaced are not the new run\'s evidence', async () => {
  const { dir } = fixture('export const big = n => n > 10\n', SLOW)
  const first = withRun(dir, { base: 'base' })
  const { closed, started } = background(dir)
  await started
  assert.match(spawnSync('node', [LOOP, 'status'], { cwd: dir, encoding: 'utf8' }).stdout, /outstanding: mutate \w+ for test_review attempt 1.*still running/)
  // The run is replaced without anyone asking the helper to stop (the race `end` cannot close by signalling).
  mkdirSync(storyDir(dir), { recursive: true })
  renameSync(join(dir, '.start-story', 'active.json'), join(storyDir(dir), 'run-1.json'))
  assert.equal(spawnSync('node', [LOOP, 'init', 'gh-2'], { cwd: dir }).status, 0)
  const done = await closed
  assert.equal(done.code, 4, done.stderr)
  assert.match(done.stderr, /this mutate finished for sc-1 run .* but run .* is no longer the active run; gh-2 run .* is/)
  const now = load(dir)
  assert.deepEqual([now.story, now.evidence, now.ops], ['gh-2', {}, undefined], 'the new run has no mutation evidence')
  assert.equal(existsSync(storyDir(dir, 'gh-2')), false, 'and nothing was written into its folder')
  const [log] = logs(dir)
  assert.deepEqual([log.status, log.run, log.attempt], ['finished', first.id, 1], 'the log stays with the run it was for')
  const [stale] = readdirSync(join(storyDir(dir), 'stale'))
  assert.match(JSON.parse(readFileSync(join(storyDir(dir), 'stale', stale), 'utf8')).why, /no longer the active run/)
})

test('R2: ending a run asks its mutation helper to stop, and what it had is kept as interrupted, not as evidence', async () => {
  const { dir, git } = fixture('export const big = n => n > 10\n', SLOW)
  withRun(dir, { base: 'base' })
  const { child, closed, started } = background(dir)
  await started
  const ended = spawnSync('node', [LOOP, 'end'], { cwd: dir, encoding: 'utf8' })
  assert.match(ended.stdout, /1 helper was still working for it \(mutate\) and asked to stop/)
  const done = await closed
  assert.notEqual(done.code, 0)
  assert.equal(spawnSync('node', [LOOP, 'init', 'gh-2'], { cwd: dir }).status, 0)
  assert.deepEqual(load(dir).evidence, {})
  assert.deepEqual(logs(dir).map(l => [l.status, l.signal]), [['interrupted', 'SIGTERM']])
  assert.equal(git('status', '--porcelain'), '')
  assert.equal(readdirSync(tmpdir()).filter(n => n.startsWith(`story-loop-mut-${child.pid}-`)).length, 0)
})

test('R2: mutants from before a return to build are not the next attempt\'s evidence; a stale error changes nothing either', async () => {
  const { dir } = fixture('export const big = n => n > 10\n', SLOW)
  withRun(dir, { base: 'base' })
  const { closed, started } = background(dir)
  await started
  // back to build: the same run, every stage from build on is on its next attempt
  update(dir, r => { for (const id of ['build', 'test_review']) r.stages[id].attempt = 2; r.evidence = {}; return r })
  const done = await closed
  assert.equal(done.code, 4, done.stderr)
  assert.match(done.stderr, /test_review is on attempt 2; this mutate started in attempt 1/)
  assert.deepEqual(load(dir).evidence, {})
  assert.deepEqual(load(dir).ops, {}, 'the helper is no longer listed')
})

test('R2: a mutation run started with no run active never attaches itself to one that appears later', async () => {
  const { dir } = fixture('export const big = n => n > 10\n', SLOW)
  const { closed } = background(dir, { inRun: false })
  await wait(500)
  withRun(dir, { base: 'base', signoff: undefined })
  const done = await closed
  assert.equal(done.code, 0, done.stderr)
  assert.deepEqual([load(dir).evidence, load(dir).ops], [{}, undefined])
  assert.equal(existsSync(storyDir(dir)), false)
})

test('R2: results merge only with evidence of the same run, attempt, tree and base', () => {
  const { dir } = fixture('export const big = n => n > 10\n', WEAK)
  const first = withRun(dir, { base: 'base' })
  assert.equal(mutate(dir, '--test', 'node check.mjs', 'calc.mjs').status, 0)
  const good = load(dir).evidence.mutants
  assert.deepEqual([good.run, good.attempt, good.total], [first.id, 1, 2])
  for (const patch of [{ run: 'another-run' }, { attempt: 7 }, { base: 'f'.repeat(40) }, { tree: 'e'.repeat(40) }]) {
    // evidence of another identity, with an outcome these mutants never produced
    update(dir, r => ({ ...r, evidence: { mutants: { ...good, ...patch, outcomes: { ...good.outcomes, 'ghost.mjs:1:aaaaaa': 'killed' }, covered: ['ghost.mjs'] } } }))
    assert.equal(mutate(dir, '--test', 'node check.mjs', 'calc.mjs').status, 0)
    const m = load(dir).evidence.mutants
    assert.deepEqual([Object.keys(m.outcomes).length, m.covered, m.logs.length], [2, ['calc.mjs'], 1], JSON.stringify(patch))
  }
  // the same identity still merges: a retry keeps the earlier log and adds no mutant
  assert.equal(mutate(dir, '--test', 'node check.mjs', 'calc.mjs').status, 0)
  assert.deepEqual([load(dir).evidence.mutants.total, load(dir).evidence.mutants.logs.length], [2, 2])
})

test('R10: with diagnostics on, a mutation run records its scope, its baseline, every mutant and its end', () => {
  const { dir, git } = fixture('export const big = n => n > 10\n', WEAK)
  const run = withRun(dir, { base: 'base', diagnostics: { enabled: true } })
  const token = `ghp_${'k'.repeat(36)}`.replace(/k/g, () => Math.floor(Math.random() * 10))
  assert.equal(mutate(dir, '--test', `API_TOKEN=${token} node check.mjs`, 'calc.mjs').status, 0)
  const { events } = readEvents(diagDir(dir, 'sc-1', run.id))
  const [start] = events.filter(e => e.kind === 'op.start')
  assert.deepEqual([start.details.kind, start.stage, start.attempt, start.tree, start.details.files, start.details.requested_base, start.details.merge_base],
    ['mutate', 'test_review', 1, git('rev-parse', 'HEAD^{tree}'), ['calc.mjs'], 'base', git('rev-parse', 'base')])
  assert.equal(JSON.stringify(events).includes(token), false, 'the test command is recorded without what looked like a token')
  assert.deepEqual(events.filter(e => e.kind === 'mutate.baseline').map(e => e.outcome), ['started', 'ok'])
  const mutants = events.filter(e => e.kind === 'mutate.mutant')
  assert.deepEqual(mutants.map(e => [e.outcome, e.details.syntax_checked]).sort(), [['killed', true], ['survived', true]])
  assert.ok(mutants.every(e => e.op === start.op && /^calc\.mjs:1:[0-9a-f]{6}$/.test(e.details.mutant) && Number.isFinite(e.elapsed_ms)))
  assert.deepEqual(events.filter(e => e.kind === 'mutate.cleanup').map(e => e.outcome), ['ok'])
  const end = events.find(e => e.kind === 'op.end')
  assert.deepEqual([end.outcome, end.reason, end.op, end.details.ownership_changed], ['ok', '1 of 2 valid killed', start.op, false])
})

test('R10: a baseline that fails is kept with its output, and leaves no evidence and no listed helper', () => {
  const { dir } = fixture('export const big = n => n > 10\n', WEAK)
  withRun(dir, { base: 'base' })
  const run = mutate(dir, '--test', 'echo the suite is broken; exit 1', 'calc.mjs')
  assert.equal(run.status, 1)
  assert.match(run.stderr, /fails on unmutated code/)
  const [log] = logs(dir)
  assert.deepEqual([log.status, log.outcome, log.code], ['baseline_failed', 'failed', 1])
  assert.match(log.output, /the suite is broken/)
  assert.deepEqual([load(dir).evidence, load(dir).ops], [{}, {}])
  for (const bad of [['--timeout', 'soon'], ['--max', '0'], ['--timeout', '-1']])
    assert.match(mutate(dir, '--test', 'node check.mjs', ...bad, 'calc.mjs').stderr, /needs a positive number/, bad.join(' '))
})

test('a second attempt on other code runs every mutant again: earlier kills are history', () => {
  const source = 'export const big = n => n > 10 && n < 100\n'
  const r = fixture(source, "import { big } from './calc.mjs'\nimport { small } from './other.mjs'\nif (!big(11) || big(5) || big(500) || !small(1)) process.exit(1)\n")
  writeFileSync(join(r.dir, 'other.mjs'), 'export const small = n => n < 3\n')
  r.git('add', '.'); r.git('commit', '-qm', 'other')
  const { dir } = r
  withRun(dir, { base: 'base' })
  const first = mutate(dir, '--test', 'node check.mjs', 'calc.mjs', 'other.mjs')
  assert.equal(first.status, 0, first.stderr)
  const killedFirst = result(first.stdout).killed
  assert.ok(killedFirst > 0)
  // The run goes back to build: the evidence becomes history, as `back` does.
  update(dir, run => ({ ...run, history: [...(run.history ?? []), { at: 'x', from: 'second_review', to: 'build', evidence: run.evidence }], evidence: {} }))
  writeFileSync(join(dir, 'other.mjs'), 'export const small = n => n < 4\n')
  r.git('commit', '-qam', 'round 2')
  const second = mutate(dir, '--test', 'node check.mjs', 'calc.mjs', 'other.mjs')
  assert.equal(second.status, 0, second.stderr)
  assert.match(second.stdout, /nothing taken over from the earlier results: kills on earlier code are history/)
  assert.doesNotMatch(second.stdout, /^carried /m)
  assert.equal(result(second.stdout).carried, 0)
  assert.deepEqual(load(dir).evidence.mutants.carried, [])
})

test('a test that fails once and passes on the rerun is a flaky test, not a kill', () => {
  const count = join(mkdtempSync(join(tmpdir(), 'sl-flaky-')), 'count')
  // Runs: 1 baseline (passes), 2 the first mutant (fails by chance), 3 its confirmation (passes), 4 the second mutant.
  const flaky = `import { readFileSync, writeFileSync } from 'node:fs'\nlet n = 0\ntry { n = Number(readFileSync(${JSON.stringify(count)}, 'utf8')) } catch {}\nwriteFileSync(${JSON.stringify(count)}, String(n + 1))\nif (n === 1) process.exit(1)\n`
  const { dir } = fixture('export const big = n => n > 10\n', flaky)
  withRun(dir, { base: 'base' })
  const out = result(mutate(dir, '--test', 'node check.mjs', 'calc.mjs').stdout)
  assert.equal(out.killed, 0)
  assert.match(mutate(dir, '--explore', '--test', 'node check.mjs', 'calc.mjs').stdout + JSON.stringify(load(dir).evidence.mutants.outcomes), /inconclusive/)
})

test('a kill is confirmed by running the failed test alone; the rest of the suite does not run a second time', () => {
  const count = join(mkdtempSync(join(tmpdir(), 'sl-narrow-')), 'count')
  // Two tests: one checks big(), the other only counts how often it ran.
  const suite = `import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { readFileSync, writeFileSync } from 'node:fs'\nimport { big } from './calc.mjs'\n` +
    `test('big is above ten (and not ten)', () => { assert.equal(big(11), true); assert.equal(big(10), false); assert.equal(big(5), false) })\n` +
    `test('bystander', () => { let n = 0; try { n = Number(readFileSync(${JSON.stringify(count)}, 'utf8')) } catch {}; writeFileSync(${JSON.stringify(count)}, String(n + 1)) })\n`
  const { dir } = fixture('export const big = n => n > 10\n', '')
  writeFileSync(join(dir, 'calc.test.mjs'), suite)
  spawnSync('git', ['add', '.'], { cwd: dir }); spawnSync('git', ['commit', '-qm', 'suite'], { cwd: dir })
  const run = spawnSync('node', [SCRIPT, '--base', 'base', '--explore', '--test', 'node --test --test-reporter=$STORY_LOOP_NODE_REPORTER --test-reporter-destination=$STORY_LOOP_REPORT calc.test.mjs', 'calc.mjs'], { cwd: dir, encoding: 'utf8' })
  const out = result(run.stdout)
  assert.ok(out.killed >= 2, run.stdout + run.stderr)
  assert.equal(out.survived, 0)
  // Every kill was confirmed by a narrowed run, and no whole-suite rerun followed.
  assert.equal(out.stats.narrowed_runs, out.killed)
  assert.equal(out.stats.mutant_runs, out.valid + out.killed)
  // The bystander ran once for the baseline and once per mutant: never in a confirmation.
  assert.equal(Number(readFileSync(count, 'utf8')), 1 + out.valid)
})

test('a cap smaller than the mutants is spread over the changed lines, not spent on the first one', () => {
  const { dir } = fixture('export const big = n => n > 10 && n < 99\nexport const small = n => n < 3 || n === 7\n', "import { big } from './calc.mjs'\nif (!big(11)) process.exit(1)\n")
  const out = mutate(dir, '--explore', '--test', 'node check.mjs', '--max', '2', 'calc.mjs').stdout
  const ran = [...out.matchAll(/^(?:killed|SURVIVED)\s+calc\.mjs:(\d+)/gm)].map(m => m[1])
  assert.deepEqual(ran, ['1', '2'], out)
  assert.match(out, /not run: calc\.mjs 6 \(over --max 2\)/)
})

test('a cap over a long diff samples its beginning, middle and end, and stdout carries counts, not the rows it did not run', () => {
  const lines = Array.from({ length: 100 }, (_, i) => `export const v${i} = (a, b) => a === b`).join('\n') + '\n'
  const { dir } = fixture(lines, '')
  const run = mutate(dir, '--explore', '--test', 'node -e 0', '--max', '10', 'calc.mjs')
  assert.equal(run.status, 0, run.stderr)
  const ran = [...run.stdout.matchAll(/^SURVIVED\s+calc\.mjs:(\d+)/gm)].map(m => Number(m[1]))
  assert.equal(ran.length, 10, run.stdout)
  assert.deepEqual(ran, [...ran].sort((a, b) => a - b), 'in source order')
  assert.ok(ran.some(n => n <= 10) && ran.some(n => n >= 40 && n <= 60) && ran.some(n => n >= 90), `beginning, middle and end: ${ran}`)
  // The 90 left out are a count with their reason; none of their source is printed.
  assert.match(run.stdout, /not run: calc\.mjs 90 \(over --max 10\)/)
  assert.equal((run.stdout.match(/a === b/g) ?? []).length, 10)
  // Every row stays inspectable in the log the output names.
  const log = run.stdout.match(/every row: (\S+)/)?.[1]
  assert.ok(log && existsSync(log), run.stdout)
  const rows = JSON.parse(readFileSync(log, 'utf8')).results
  assert.deepEqual([rows.length, rows.filter(r => r.outcome === 'skipped').length], [100, 90])
  assert.equal(result(run.stdout).skipped, 90, 'the RESULT line is unchanged')
})

test('a flaky assertion that fails another way once its setup is filtered out is inconclusive, never a kill', () => {
  const flag = join(mkdtempSync(join(tmpdir(), 'sl-flake-')), 'failed-once')
  // The test never looks at calc.mjs. It fails an assertion once (the mutant of line 2 happens to be in the
  // copy then); run alone, its prerequisite is filtered out and it throws instead; the whole suite passes.
  const suite = `import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { readFileSync, writeFileSync, existsSync } from 'node:fs'\nimport { big } from './calc.mjs'\n` +
    `let state = null\n` +
    `test('prepares the state', () => { state = { ready: true } })\n` +
    `test('big is above ten (and not ten)', () => { assert.equal(big(11), true); assert.equal(big(10), false) })\n` +
    `test('checks the state', () => {\n  if (readFileSync('calc.mjs', 'utf8').includes('!==') && !existsSync(${JSON.stringify(flag)})) { writeFileSync(${JSON.stringify(flag)}, ''); assert.fail('flaky once') }\n  assert.equal(state.ready, true)\n})\n`
  const { dir } = fixture('export const big = n => n > 10\nexport const same = (a, b) => a === b\n', '')
  writeFileSync(join(dir, 'calc.test.mjs'), suite)
  spawnSync('git', ['add', '.'], { cwd: dir }); spawnSync('git', ['commit', '-qm', 'suite'], { cwd: dir })
  const run = spawnSync('node', [SCRIPT, '--base', 'base', '--explore', '--test', 'node --test --test-reporter=$STORY_LOOP_NODE_REPORTER --test-reporter-destination=$STORY_LOOP_REPORT calc.test.mjs', 'calc.mjs'], { cwd: dir, encoding: 'utf8' })
  const out = result(run.stdout)
  assert.match(run.stdout, /unclear\s+calc\.mjs:2 /, run.stdout + run.stderr)
  assert.deepEqual([out.killed, out.inconclusive], [2, 1], 'line 1\'s real kills stand; line 2\'s flake is not one')
  assert.ok(existsSync(flag), 'the flake fired')
})

test('re-signing the lane carries no earlier mutation evidence: B must run again under the new lane; a same-lane rerun keeps it', async () => {
  const { passProblem } = await import('../skills/story-loop/scripts/loop.mjs')
  const { LANE } = await import('./helpers.mjs')
  const r = fixture('export const big = n => n > 10\n', "import { big } from './calc.mjs'\nimport { small } from './other.mjs'\nif (!big(11) || big(10) || !small(2) || small(3)) process.exit(1)\n")
  writeFileSync(join(r.dir, 'other.mjs'), 'export const small = n => n < 3\n'); r.git('add', '.'); r.git('commit', '-qm', 'other')
  const { dir } = r
  withRun(dir, { base: 'base', lane: { ...LANE, lane: 'light' } })
  for (const file of ['calc.mjs', 'other.mjs']) assert.equal(mutate(dir, '--test', 'node check.mjs', file).status, 0)
  assert.equal(passProblem(dir, load(dir), 'test_review'), null, 'both files count under light')
  // Same lane, A again: B's outcomes stay.
  assert.equal(mutate(dir, '--test', 'node check.mjs', 'calc.mjs').status, 0)
  assert.deepEqual(load(dir).evidence.mutants.covered.sort(), ['calc.mjs', 'other.mjs'])
  // Re-signed heavy; nobody clears the evidence. Only A runs again.
  update(dir, run => ({ ...run, lane: { ...LANE, lane: 'heavy' } }))
  assert.equal(mutate(dir, '--test', 'node check.mjs', 'calc.mjs').status, 0)
  const m = load(dir).evidence.mutants
  assert.deepEqual([m.lane, m.covered], ['heavy', ['calc.mjs']])
  assert.ok(Object.keys(m.outcomes).every(id => id.startsWith('calc.mjs:')), 'no light outcome relabelled heavy')
  assert.match(passProblem(dir, load(dir), 'test_review'), /not mutated: other\.mjs/)
  assert.equal(mutate(dir, '--test', 'node check.mjs', 'other.mjs').status, 0)
  assert.equal(passProblem(dir, load(dir), 'test_review'), null)
})

test('a lane re-signed while mutate runs makes its result stale: nothing is written under either lane', async () => {
  const { LANE } = await import('./helpers.mjs')
  const { dir } = fixture('export const big = n => n > 10\n', SLOW)
  withRun(dir, { base: 'base', lane: { ...LANE, lane: 'light' } })
  const { closed, started } = background(dir)
  await started
  update(dir, run => ({ ...run, lane: { ...LANE, lane: 'heavy' } }))
  const done = await closed
  assert.equal(done.code, 4, done.stderr)
  assert.match(done.stderr, /re-signed .*heavy/)
  assert.equal(load(dir).evidence?.mutants, undefined)
})

// ---- the claim comes before the slow preparation ----------------------------------
// A `node` on PATH that, on its first `node --check` (mutate.mjs's syntax probe), says so in
// <gate>/at-probe and waits (bounded) for <gate>/release; everything else is the real node.
function probeGate() {
  const gate = mkdtempSync(join(tmpdir(), 'sl-gate-'))
  const bin = join(gate, 'bin'); mkdirSync(bin)
  writeFileSync(join(bin, 'node'), `#!/bin/sh\nif [ "$1" = "--check" ] && [ ! -f "${gate}/at-probe" ]; then\n  touch "${gate}/at-probe"\n  i=0; while [ ! -f "${gate}/release" ] && [ $i -lt 300 ]; do sleep 0.05; i=$((i+1)); done\nfi\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 })
  const until = async (file, ms = 15000) => { for (const end = Date.now() + ms; !existsSync(join(gate, file)); ) { if (Date.now() > end) throw new Error(`${file} never appeared`); await wait(25) } }
  const start = (dir, files = ['calc.mjs']) => {
    const child = spawn(process.execPath, [SCRIPT, '--adapter', 'exit', '--base', 'base', '--test', 'node check.mjs', ...files], { cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } })
    let stderr = ''
    child.stderr.on('data', c => { stderr += c })
    return { child, closed: new Promise(ok => child.on('close', (code, signal) => ok({ code, signal, stderr }))) }
  }
  return { start, atProbe: () => until('at-probe'), release: () => writeFileSync(join(gate, 'release'), '') }
}
const atTestReview = dir => update(dir, r => { for (const id of ['contract', 'build', 'quality']) r.stages[id].status = 'passed'; r.stages.test_review.status = 'running'; return r })
const runningClaims = dir => Object.entries(load(dir).claims ?? {}).filter(([, c]) => c.state === 'running')

test('a round back while mutate is still checking syntax: its result is stale, never the next attempt\'s, and no claim is stranded', async () => {
  const { dir } = fixture('export const big = n => n > 10\n', WEAK)
  withRun(dir, { base: 'base' }); atTestReview(dir)
  const g = probeGate()
  const { closed } = g.start(dir)
  await g.atProbe()
  assert.deepEqual(runningClaims(dir).map(([k]) => k), ['test_review:calc.mjs'], 'claimed before the probe')
  const back = spawnSync('node', [LOOP, 'back', 'test_review', 'build', 'a test is missing'], { cwd: dir, encoding: 'utf8' })
  assert.equal(back.status, 0, back.stderr)
  g.release()
  const done = await closed
  assert.equal(done.code, 4, done.stderr)
  assert.match(done.stderr, /test_review is on attempt 2; this mutate started in attempt 1/)
  const now = load(dir)
  assert.deepEqual([now.stages.test_review.attempt, now.evidence?.mutants, runningClaims(dir), now.ops ?? {}], [2, undefined, [], {}])
})

test('a newer helper for the same file wins even when the older one is still preparing; disjoint files merge', async () => {
  const r = fixture('export const big = n => n > 10\n', "import { big } from './calc.mjs'\nimport { small } from './other.mjs'\nif (!big(11) || big(10) || !small(2) || small(3)) process.exit(1)\n")
  writeFileSync(join(r.dir, 'other.mjs'), 'export const small = n => n < 3\n'); r.git('add', '.'); r.git('commit', '-qm', 'other')
  const { dir } = r
  withRun(dir, { base: 'base' }); atTestReview(dir)
  const g = probeGate()
  const older = g.start(dir, ['calc.mjs'])
  await g.atProbe()
  // A replacement for calc.mjs, and a call for other.mjs, both finish while the first is held.
  assert.equal(mutate(dir, '--test', 'node check.mjs', 'calc.mjs').status, 0)
  assert.equal(mutate(dir, '--test', 'node check.mjs', 'other.mjs').status, 0)
  const logs = load(dir).evidence.mutants.logs.length
  g.release()
  const done = await older.closed
  assert.equal(done.code, 4, done.stderr)
  assert.match(done.stderr, /a newer mutate .* replaced calc\.mjs/)
  const m = load(dir).evidence.mutants
  assert.deepEqual([m.covered.sort(), m.logs.length, runningClaims(dir)], [['calc.mjs', 'other.mjs'], logs, []])
})

test('a mutate stopped while it prepares settles its claim: the gate says it did not finish', async () => {
  const { dir } = fixture('export const big = n => n > 10\n', WEAK)
  withRun(dir, { base: 'base' }); atTestReview(dir)
  const g = probeGate()
  const { child, closed } = g.start(dir)
  await g.atProbe()
  assert.deepEqual(runningClaims(dir).map(([k]) => k), ['test_review:calc.mjs'], 'held while it prepares')
  child.kill('SIGTERM')
  g.release()
  await closed
  const claim = load(dir).claims['test_review:calc.mjs']
  assert.equal(claim.state, 'failed')
  assert.deepEqual(load(dir).ops ?? {}, {})
})

test('--plan mutates multiple files with separate test commands in one worktree pool and deduplicates baselines', () => {
  const { dir, git } = repo()
  writeFileSync(join(dir, 'a.mjs'), 'export const a = n => false\n')
  writeFileSync(join(dir, 'b.mjs'), 'export const b = n => false\n')
  writeFileSync(join(dir, 'c.mjs'), 'export const c = n => false\n')
  writeFileSync(join(dir, 'check-a.mjs'), "import { a } from './a.mjs'; if (!a(11) || a(10)) process.exit(1)\n")
  writeFileSync(join(dir, 'check-bc.mjs'), "import { b } from './b.mjs'; import { c } from './c.mjs'; if (!b(11) || b(10) || !c(11) || c(10)) process.exit(1)\n")
  git('add', '.'); git('commit', '-qm', 'base'); git('branch', 'base')
  writeFileSync(join(dir, 'a.mjs'), 'export const a = n => n > 10\n')
  writeFileSync(join(dir, 'b.mjs'), 'export const b = n => n > 10\n')
  writeFileSync(join(dir, 'c.mjs'), 'export const c = n => n > 10\n')
  git('add', '.'); git('commit', '-qm', 'story')
  withRun(dir, { base: 'base' }); atTestReview(dir)
  const planFile = join(dir, '.start-story', 'plan.json')
  writeFileSync(planFile, JSON.stringify([
    { test: 'node check-a.mjs', adapter: 'exit', files: ['a.mjs'] },
    { test: 'node check-bc.mjs', adapter: 'exit', files: ['b.mjs'] },
    { test: 'node check-bc.mjs', adapter: 'exit', files: ['c.mjs'] },
  ]))
  const out = spawnSync('node', [SCRIPT, '--base', 'base', '--plan', planFile, '--jobs', '2'], { cwd: dir, encoding: 'utf8' })
  assert.equal(out.status, 0, out.stdout + out.stderr)
  const m = load(dir).evidence.mutants
  assert.deepEqual(m.covered.sort(), ['a.mjs', 'b.mjs', 'c.mjs'])
  assert.equal(mutantsProblem(m), null)
  const res = JSON.parse(out.stdout.match(/RESULT (.*)/)[1])
  assert.equal(res.killed, 6)
  // Two distinct test commands on 2 slots = 4 initial baselines (not 6 for 3 entries), plus exit-adapter clean rechecks.
  assert.equal(res.stats.baseline_runs - res.stats.rechecks, 4, 'identical test commands share one baseline per slot')
})

test('unchanged unmutatable file waiver carries forward across attempts by blob SHA, and drops if the file changes', () => {
  const { dir, git } = repo()
  const loopScript = fileURLToPath(new URL('../skills/story-loop/scripts/loop.mjs', import.meta.url))
  const loopCli = (...args) => spawnSync('node', [loopScript, ...args], { cwd: dir, encoding: 'utf8' })
  writeFileSync(join(dir, 'calc.mjs'), 'export const big = n => false\n')
  writeFileSync(join(dir, 'pack.mjs'), '// entry\n')
  writeFileSync(join(dir, 'check.test.mjs'), "import { big } from './calc.mjs'; if (!big(11) || big(10)) process.exit(1)\n")
  git('add', '.'); git('commit', '-qm', 'base'); git('branch', 'base')
  writeFileSync(join(dir, 'calc.mjs'), 'export const big = n => n > 10\n')
  writeFileSync(join(dir, 'pack.mjs'), "import './calc.mjs'\n")
  git('add', '.'); git('commit', '-qm', 'story')
  withRun(dir, { base: 'base' }); atTestReview(dir)
  assert.equal(mutate(dir, '--test', 'node check.test.mjs', 'calc.mjs').status, 0)
  assert.match(mutantsProblem(load(dir).evidence.mutants), /not mutated: pack\.mjs/)
  assert.equal(loopCli('mutant', 'accept', 'pack.mjs', 'bare import entry').status, 0)
  assert.equal(mutantsProblem(load(dir).evidence.mutants), null)
  // Simulate a later attempt where calc.mjs changed, but pack.mjs is byte-for-byte identical.
  assert.equal(loopCli('back', 'test_review', 'build', 'tweak calc').status, 0)
  writeFileSync(join(dir, 'calc.mjs'), 'export const big = n => n > 9\n')
  writeFileSync(join(dir, 'check.test.mjs'), "import { big } from './calc.mjs'; if (!big(10) || big(9)) process.exit(1)\n")
  git('add', 'calc.mjs', 'check.test.mjs'); git('commit', '-qm', 'tweak calc')
  update(dir, r => { r.stages.build.status = 'passed'; r.stages.quality.status = 'passed'; r.stages.test_review.status = 'running'; return r })
  const r2 = mutate(dir, '--test', 'node check.test.mjs', 'calc.mjs')
  assert.equal(r2.status, 0, r2.stdout + r2.stderr)
  assert.match(r2.stdout, /carried unchanged file waiver.*pack\.mjs/)
  assert.equal(load(dir).evidence.mutants.dispositions['pack.mjs'], 'bare import entry')
  assert.equal(mutantsProblem(load(dir).evidence.mutants), null)
  // Now modify pack.mjs: its blob SHA changes, so the old waiver must NOT carry.
  assert.equal(loopCli('back', 'test_review', 'build', 'edit pack').status, 0)
  writeFileSync(join(dir, 'pack.mjs'), "import './calc.mjs'\nexport const x = 1\n")
  git('add', 'pack.mjs'); git('commit', '-qm', 'edit pack')
  update(dir, r => { r.stages.build.status = 'passed'; r.stages.quality.status = 'passed'; r.stages.test_review.status = 'running'; return r })
  assert.equal(mutate(dir, '--test', 'node check.test.mjs', 'calc.mjs').status, 0)
  assert.equal(load(dir).evidence.mutants.dispositions['pack.mjs'], undefined)
  assert.match(mutantsProblem(load(dir).evidence.mutants), /not mutated: pack\.mjs/)
})
