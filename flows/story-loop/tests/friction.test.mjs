import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { update, load, runDir, lessonsProblem, frictionProblem } from '../skills/story-loop/scripts/loop.mjs'
import { readLedger, summary, ledgerFile } from '../skills/story-loop/scripts/ledger.mjs'
import { repo, withRun } from './helpers.mjs'

const LOOP = fileURLToPath(new URL('../skills/story-loop/scripts/loop.mjs', import.meta.url))
const HOOK = fileURLToPath(new URL('../skills/story-loop/scripts/hook.mjs', import.meta.url))
const cli = (cwd, ...args) => spawnSync('node', [LOOP, ...args], { cwd, encoding: 'utf8' })
const fire = (cwd, input) => spawnSync('node', [HOOK], { input: JSON.stringify({ cwd, session_id: 's1', ...input }), encoding: 'utf8' })
const feed = dir => readFileSync(join(dir, '.start-story', 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.kind === 'friction')

test('failed tool calls, guard denials and refused loop.mjs commands are counted in the feed, diagnostics off', () => {
  const { dir } = repo()
  withRun(dir, { owner: { session: 's1', since: 'x', heartbeat: Date.now() } })
  writeFileSync(join(dir, '.start-story', 'events.jsonl'), '')
  // Made up per run, as in sanitize.test.mjs: no credential-shaped literal in the source for a secret scanner to report.
  const canary = `FAKE_CANARY_${Math.random().toString(36).slice(2, 10)}`
  const failed = { hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: `npm run seed -- --token=${canary}` }, error: 'Exit code 1: port 3000 in use' }
  fire(dir, failed); fire(dir, failed)
  fire(dir, { ...failed, is_interrupt: true }) // the human stopped it: not friction
  fire(dir, { ...failed, session_id: 'someone-else' }) // not this run's session
  assert.equal(fire(dir, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push origin HEAD' } }).status, 2)
  assert.equal(cli(dir, 'pass', 'build').status, 1)
  const f = feed(dir)
  assert.deepEqual(f.map(e => [e.what, e.program, e.stage]), [['tool', 'npm', 'contract'], ['tool', 'npm', 'contract'], ['guard', 'git', 'contract'], ['refused', 'loop.mjs pass', 'build']])
  assert.ok(f.every(e => e.reason.length <= 160 && !JSON.stringify(e).includes(canary)), 'small and redacted')
  assert.ok(!readFileSync(join(dir, '.start-story', 'events.jsonl'), 'utf8').includes('diagnostics'), 'no diagnostics stream needed')

  // what workers and the verifier reported sits beside the counts
  update(dir, r => ({ ...r, tasks: [{ id: 't1', tier: 'sonnet', status: 'accepted', friction: 'the brief named port 3000; the app ran on 3002' }, { id: 't2', tier: 'haiku', status: 'accepted', friction: 'none' }] }))
  mkdirSync(runDir(dir, load(dir)), { recursive: true })
  writeFileSync(join(runDir(dir, load(dir)), 'results.json'), JSON.stringify({ request: 'v1', friction: 'the login page took two tries', results: [] }))
  const out = cli(dir, 'friction').stdout
  assert.match(out, /2 failed tool calls · 1 guard denials · 1 refused loop\.mjs commands/)
  assert.match(out, /by stage: contract 3, build 1/)
  assert.match(out, /2×  npm: Exit code 1: port 3000 in use/)
  assert.match(out, /t1 \(sonnet\): the brief named port 3000/)
  assert.match(out, /verifier \(v1\): the login page took two tries/)
  assert.doesNotMatch(out, /t2/)
  assert.match(out, /loop\.mjs put friction/)
})

test('the retro needs the friction list, and every item in a lesson; the ledger counts it', () => {
  assert.match(frictionProblem([{ id: 'x1' }]), /needs "what"/)
  assert.match(frictionProblem([{ id: 'x1', what: 'a' }, { id: 'x1', what: 'b' }]), /used twice/)
  assert.equal(frictionProblem([]), null)
  assert.match(lessonsProblem({ lessons: [] }), /record what slowed this run down first: loop\.mjs friction/)
  const lesson = { id: 'l1', pattern: 'port-guessed', from: ['x1'], check: 'tooling', proposal: 'a .devloops run.readyUrl for the app port' }
  assert.match(lessonsProblem({ lessons: [], friction: [{ id: 'x1', what: 'port guessed' }] }), /1 corrections have no lesson: x1/)
  assert.equal(lessonsProblem({ lessons: [lesson], friction: [{ id: 'x1', what: 'port guessed' }] }), null)
  assert.equal(lessonsProblem({ lessons: [{ ...lesson, check: 'factory', proposal: 'stages/verify.md names the ports file' }], friction: [{ id: 'x1', what: 'port guessed' }] }), null)
  assert.equal(lessonsProblem({ lessons: [{ id: 'l1', pattern: 'flaky-network', from: ['x1'], check: 'none', note: 'one outage, nothing to build' }], friction: [{ id: 'x1', what: 'npm registry timed out' }] }), null)

  const { dir } = repo()
  withRun(dir, { owner: { session: 's1', since: 'x', heartbeat: Date.now() } })
  writeFileSync(join(dir, '.start-story', 'events.jsonl'), '')
  const failed = { hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: 'bin/rails db:seed' }, error: 'boom' }
  fire(dir, failed); fire(dir, failed)
  update(dir, r => { for (const s of Object.values(r.stages)) s.status = 'passed'; r.stages.retro.status = 'pending'; return r })
  assert.equal(cli(dir, 'start', 'retro').status, 0)
  assert.equal(cli(dir, 'put', 'lessons', JSON.stringify([{ ...lesson, new: true }])).status, 0)
  assert.match(cli(dir, 'pass', 'retro').stderr, /record what slowed this run down first/)
  assert.match(cli(dir, 'put', 'friction', '[{"id":"x1"}]').stderr, /needs "what"/)
  assert.equal(cli(dir, 'put', 'friction', JSON.stringify([{ id: 'x1', what: 'the seed task failed twice before the port was found' }])).status, 0)
  const passed = cli(dir, 'pass', 'retro')
  assert.equal(passed.status, 0, passed.stderr)
  const [entry] = readLedger(dir)
  assert.deepEqual([entry.friction.tool_failed, entry.friction.by_program, entry.friction.items], [2, { rails: 2 }, [{ id: 'x1', what: 'the seed task failed twice before the port was found' }]])
  const text = summary(readLedger(dir))
  assert.match(text, /Failed tool calls per run \(1 run counted\): 2/)
  assert.match(text, /2×  rails  \(1 run\)/)
})

test('a lesson slug the ledger does not know is refused, with the known ones nearest first, unless it says new', () => {
  const { dir } = repo()
  withRun(dir)
  const file = ledgerFile(dir)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, ['missing-empty-state', 'hardcoded-path', 'n-plus-one'].map((pattern, i) => JSON.stringify({ run: `r${i}`, story: `sc-${i}`, lessons: [{ id: 'l1', pattern, check: 'test', proposal: 'x' }] })).join('\n') + '\n')
  const lesson = { id: 'l1', pattern: 'missing-empty-states', from: ['r1'], check: 'test', proposal: 'a spec' }
  assert.match(cli(dir, 'put', 'lessons', JSON.stringify([lesson])).stderr, /knows no pattern missing-empty-states;[\s\S]*nearest first: missing-empty-state, /)
  assert.equal(cli(dir, 'put', 'lessons', JSON.stringify([{ ...lesson, pattern: 'missing-empty-state' }])).status, 0)
  assert.equal(cli(dir, 'put', 'lessons', JSON.stringify([{ ...lesson, pattern: 'race-on-publish', new: true }])).status, 0)
})
