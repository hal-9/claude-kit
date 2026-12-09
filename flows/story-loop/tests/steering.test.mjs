import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { newRun, move, load, update, addDirective, endDirectives, steering, inEffect, readInbox, status } from '../skills/story-loop/scripts/loop.mjs'
import { repo, withRun } from './helpers.mjs'

const LOOP = fileURLToPath(new URL('../skills/story-loop/scripts/loop.mjs', import.meta.url))
const cli = (dir, ...args) => spawnSync(process.execPath, [LOOP, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, STORY_LOOP_NO_BOARD: '1' } })
const passed = (run, ...stages) => { for (const id of stages) run.stages[id].status = 'passed'; return run }

test('a directive is queued while a step runs, in effect at a safe point, idempotent, and rejected when it cannot hold', () => {
  let run = move(newRun('sc-1'), 'start', 'contract')
  let a = addDirective(run, { kind: 'pause' })
  assert.deepEqual([a.result, a.directive.id], ['queued', 's1'], 'the contract is running: the pause waits for the next safe point')
  run = a.run
  assert.equal(addDirective(run, { kind: 'pause' }).result, 'same')
  assert.equal(addDirective(run, { kind: 'hold', stage: 'push' }).result, 'queued')
  assert.match(addDirective(run, { kind: 'hold', stage: 'contract' }).directive.why, /contract is already running/)
  assert.match(addDirective(run, { kind: 'hold', stage: 'nope' }).directive.why, /unknown stage "nope"/)
  assert.throws(() => addDirective(run, { kind: 'stop' }), /unknown directive/)
  // nothing running: the safe point is now
  const idle = passed(newRun('sc-1'), 'contract')
  assert.equal(addDirective(idle, { kind: 'pause' }).result, 'in_effect')
  assert.equal(addDirective(idle, { kind: 'hold', stage: 'build' }).result, 'in_effect')
  assert.equal(addDirective(idle, { kind: 'hold', stage: 'push' }).result, 'queued')
  // the ended run takes no directive; withdraw ends a queued one, resume only the ones in effect
  assert.match(addDirective(passed(newRun('sc-1'), ...Object.keys(newRun('sc-1').stages)), { kind: 'pause' }).directive.why, /no stage left/)
  const w = endDirectives(run, { id: 's1' })
  assert.deepEqual([w.ended[0].state, steering(w.run).length], ['withdrawn', 0])
  assert.deepEqual(endDirectives(run).ended, [], 'resume releases nothing that is not in effect')
  assert.throws(() => endDirectives(run, { id: 's9' }), /no directive "s9"/)
})

test('the loop enforces a pause and a hold at the stage boundary; resume releases it and wakes the conductor', () => {
  const { dir } = repo()
  withRun(dir)
  assert.equal(cli(dir, 'start', 'contract').status, 0)
  const asked = cli(dir, 'steer', 'pause')
  assert.match(asked.stdout, /s1 pause at the next safe point: queued/)
  assert.match(cli(dir, 'steer', 'hold', 'contract').stdout, /contract is already running/)
  assert.match(cli(dir, 'status').stdout, /STEERING: s1 pause at the next safe point · queued \(from the chat\)/)
  // the step in progress finishes; the next stage does not start, and the pause is now in effect
  update(dir, r => passed(r, 'contract'))
  const refused = cli(dir, 'start', 'build')
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /build does not start: the human steered the run \(s1 pause at the next safe point\)\. Stop here: loop\.mjs wait build human "paused from the board \(s1\)"/)
  assert.equal(inEffect(load(dir))[0].id, 's1')
  // waiting on the human outside the human stages is allowed while a directive is in effect
  assert.equal(cli(dir, 'wait', 'build', 'human', 'paused from the board (s1)').status, 0)
  // resume: released, a note wakes the waiter, and build starts
  const resumed = cli(dir, 'steer', 'resume')
  assert.match(resumed.stdout, /s1 pause at the next safe point: released/)
  assert.match(readInbox(dir, load(dir)).at(-1).text, /resumed the run from the board \(s1 pause at the next safe point\)\. Go on where you stopped: start build/)
  assert.equal(cli(dir, 'start', 'build').status, 0)
  // a hold before a later stage stops only that stage
  assert.match(cli(dir, 'steer', 'hold', 'push').stdout, /s3 hold before push: queued/)
  update(dir, r => passed(r, 'build', 'quality', 'second_review', 'test_review', 'verify'))
  assert.match(cli(dir, 'skip', 'push', 'human: x').stderr, /push does not start: .*s3 hold before push/)
  assert.equal(cli(dir, 'steer', 'withdraw', 's3').status, 0)
  assert.equal(cli(dir, 'start', 'push').status, 0)
  const log = load(dir).steering.list.map(d => [d.id, d.log.map(l => l.state).join('>')])
  assert.deepEqual(log, [['s1', 'queued>in_effect>released'], ['s2', 'rejected'], ['s3', 'queued>in_effect>withdrawn']])
  assert.match(status(load(dir)), /^(?![\s\S]*STEERING)/, 'nothing active, nothing listed')
})
