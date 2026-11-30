// The human always knows where to look: the script starts the board and prints its
// address, and the Stop hook shows it to them when a stage waits on them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boardUrl, load, save } from '../skills/story-loop/scripts/loop.mjs'
import { repo, withRun } from './helpers.mjs'

const LOOP = fileURLToPath(new URL('../skills/story-loop/scripts/loop.mjs', import.meta.url))
const HOOK = fileURLToPath(new URL('../skills/story-loop/scripts/hook.mjs', import.meta.url))
const wait = ms => new Promise(ok => setTimeout(ok, ms))
// As in a real session: nothing holds the board back, on a port of its own and without opening a browser.
const real = port => ({ ...process.env, STORY_LOOP_NO_BOARD: '', STORY_LOOP_BOARD_ARGS: `--no-open --port ${port}` })
const kill = dir => { try { process.kill(JSON.parse(readFileSync(join(dir, '.start-story', 'board.json'), 'utf8')).pid) } catch {} }

test('waiting on the human starts the board when none runs, and the output ends with its address', async t => {
  const { dir } = repo()
  withRun(dir)
  t.after(() => kill(dir))
  const port = 46000 + (process.pid % 1000)
  assert.equal(boardUrl(dir), null)
  const quiet = spawnSync('node', [LOOP, 'wait', 'contract', 'human', 'sign-off'], { cwd: dir, encoding: 'utf8' })
  assert.doesNotMatch(quiet.stdout, /board/i, 'the tests themselves start no board')
  spawnSync('node', [LOOP, 'start', 'contract'], { cwd: dir })
  const out = spawnSync('node', [LOOP, 'wait', 'contract', 'human', 'sign-off'], { cwd: dir, encoding: 'utf8', env: real(port) })
  assert.equal(out.status, 0, out.stderr)
  const url = `http://127.0.0.1:${port}`
  assert.ok(out.stdout.trimEnd().endsWith(`End your message to the human with this line, word for word:\nNeeds you on the board: ${url}`), out.stdout)
  assert.equal(boardUrl(dir), url)
  assert.equal((await fetch(url)).status, 200, 'the board answers at the address it gave')
  // A board that runs is found, not started twice; every status names it.
  const again = spawnSync('node', [LOOP, 'status'], { cwd: dir, encoding: 'utf8', env: real(port + 1) })
  assert.match(again.stdout, new RegExp(`^board: ${url}$`, 'm'))
  kill(dir)
  for (let i = 0; i < 30 && boardUrl(dir); i++) await wait(100)
  assert.equal(boardUrl(dir), null, 'the address of a board that is gone is not handed out')
})

test('when the session stops on a stage that waits on the human, the hook shows them where to look', async t => {
  const { dir } = repo()
  withRun(dir, { owner: { session: 's1', heartbeat: Date.now() } })
  t.after(() => kill(dir))
  const port = 47000 + (process.pid % 1000)
  spawnSync('node', [LOOP, 'start', 'contract'], { cwd: dir })
  spawnSync('node', [LOOP, 'wait', 'contract', 'human', 'sign-off'], { cwd: dir, env: real(port) })
  const fire = () => spawnSync('node', [HOOK], { cwd: dir, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'Stop', session_id: 's1', cwd: dir }) })
  const said = JSON.parse(fire().stdout)
  assert.equal(said.systemMessage, `story-loop sc-1 · Contract waits for you. Needs you on the board: http://127.0.0.1:${port}`)
  assert.equal(said.decision, undefined, 'it informs; it does not hold the session')
  // Workers at work, nobody asked: the address is still shown, as a place to follow along.
  const run = load(dir); run.stages.contract = { ...run.stages.contract, status: 'waiting', waiting_on: 'background' }; save(dir, run)
  assert.match(JSON.parse(fire().stdout).systemMessage, /^story-loop sc-1\. Follow the run on the board: http/)
})
