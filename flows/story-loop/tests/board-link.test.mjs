// The human always knows where to look: the script starts the board and prints its
// address, and the Stop hook shows it to them when a stage waits on them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boardUrl, load, save } from '../skills/story-loop/scripts/loop.mjs'
import { repo, withRun, freePort } from './helpers.mjs'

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
  const port = await freePort()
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
  const port = await freePort()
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

const SKILL = fileURLToPath(new URL('../skills/story-loop', import.meta.url))
const boardJson = dir => join(dir, '.start-story', 'board.json')
const end = (cwd, env = process.env) => spawnSync('node', [LOOP, 'end'], { cwd, encoding: 'utf8', env })
const until = async (what, ok) => { for (let i = 0; i < 100; i++) { if (ok()) return; await wait(50) } assert.fail(`timed out: ${what}`) }
const gone = pid => { try { process.kill(pid, 0); return false } catch { return true } }
// A board started by hand, with the arguments and from the install the test names.
async function board(t, dir, root, install = SKILL) {
  const port = await freePort()
  const child = spawn('node', [join(install, 'board', 'server.mjs'), ...root, '--no-open', '--port', String(port)], { cwd: dir, stdio: 'ignore' })
  t.after(() => child.kill('SIGKILL'))
  await until('the board listens', () => boardUrl(dir))
  return { child, url: `http://127.0.0.1:${port}` }
}

test('end stops the board of its checkout and takes its address away', async t => {
  const { dir } = repo()
  withRun(dir)
  t.after(() => kill(dir))
  const port = await freePort()
  spawnSync('node', [LOOP, 'start', 'contract'], { cwd: dir })
  spawnSync('node', [LOOP, 'wait', 'contract', 'human', 'sign-off'], { cwd: dir, env: real(port) })
  const { pid } = JSON.parse(readFileSync(boardJson(dir), 'utf8'))
  t.after(() => { try { process.kill(pid, 'SIGKILL') } catch {} })
  const ended = end(dir)
  assert.equal(ended.status, 0, ended.stderr)
  assert.equal(existsSync(boardJson(dir)), false)
  assert.match(ended.stdout, new RegExp(`^the board at http://127\\.0\\.0\\.1:${port} was stopped\nrun sc-1 ended; `))
  await until('the board exits', () => gone(pid))
})

// Every case is this checkout's own board, however ps shows the root it was given.
for (const [name, given] of [
  ['a relative root, from another install', ({ base }) => { const old = join(base, 'old'); symlinkSync(SKILL, old); return { root: '.', install: old } }],
  ['a symlinked root with a space, whose first word is another directory', ({ dir, base }) => { symlinkSync(dir, `${base} link`); return { root: `${base} link` } }],
  ['a root ps prints escaped, by a user in another locale and time zone', ({ dir, base }) => { symlinkSync(dir, join(base, 'Müller')); return { root: join(base, 'Müller'), env: { ...process.env, LC_ALL: 'de_DE.UTF-8', TZ: 'Europe/Berlin' } } }],
]) test(`end stops a board started with ${name}`, async t => {
  const { dir } = repo()
  withRun(dir)
  mkdirSync(join(dir, 'sub'))
  const { root, install, env } = given({ dir, base: mkdtempSync(join(tmpdir(), 'sl-base-')) })
  const { child } = await board(t, dir, ['--root', root], install)
  assert.equal(end(join(dir, 'sub'), env).status, 0)
  await until('the board exits', () => child.signalCode === 'SIGTERM')
})

// A's board file names the pid of B's board. A backdated file is older than that board, as after a
// reused pid; a fresh one is newer, so only the root B's board was given tells them apart.
const backdate = file => utimesSync(file, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
for (const [name, args, old] of [
  ['its absolute root, also when the file is newer than that board', b => ['--root', b], false],
  ['a relative root', () => ['--root', '.'], true],
  ['no root', () => [], true],
]) test(`end leaves the board of another checkout running, started with ${name}`, async t => {
  const a = repo().dir, b = repo().dir
  withRun(a); withRun(b)
  const { child, url } = await board(t, b, args(b))
  writeFileSync(boardJson(a), JSON.stringify({ url: 'http://127.0.0.1:1', port: 1, pid: child.pid }))
  if (old) backdate(boardJson(a))
  const ended = end(a)
  assert.equal(ended.status, 0, ended.stderr)
  assert.doesNotMatch(ended.stdout, /board/)
  assert.equal(existsSync(boardJson(a)), false)
  await wait(200)
  assert.equal((await fetch(url)).status, 200)
  assert.equal(boardUrl(b), url)
})

for (const [name, file, { argv = [], old = false } = {}] of [
  ['is missing', () => null],
  ['does not parse', () => '{"url":'],
  ['names a process that is gone', () => ({ pid: spawnSync('true').pid })],
  ['names another program', sleeper => ({ pid: sleeper.pid })],
  ['is older than a program that has the board\'s script among its arguments', sleeper => ({ pid: sleeper.pid }), { argv: [join(SKILL, 'board', 'server.mjs')], old: true }],
]) test(`end signals nothing when the board file ${name}`, async t => {
  const { dir } = repo()
  withRun(dir)
  const sleeper = spawn('node', ['-e', 'setInterval(() => {}, 1000)', ...argv], { stdio: 'ignore' })
  t.after(() => sleeper.kill('SIGKILL'))
  const content = file(sleeper)
  if (content) writeFileSync(boardJson(dir), typeof content === 'string' ? content : JSON.stringify({ url: 'http://127.0.0.1:1', port: 1, ...content }))
  if (old) backdate(boardJson(dir))
  const ended = end(dir)
  assert.equal(ended.status, 0, ended.stderr)
  assert.doesNotMatch(ended.stdout, /board/)
  assert.equal(existsSync(boardJson(dir)), false)
  await wait(200)
  assert.deepEqual([sleeper.exitCode, sleeper.signalCode], [null, null])
})

test('a run that parks keeps its board: only end stops it', async t => {
  const { dir } = repo()
  const run = withRun(dir)
  for (const s of Object.values(run.stages)) s.status = 'passed'
  run.stages.review = { ...run.stages.review, status: 'waiting', waiting_on: 'reviewers' }
  run.stages.retro.status = 'pending'
  save(dir, run)
  const { url } = await board(t, dir, ['--root', dir])
  const parked = spawnSync('node', [LOOP, 'park', 'Anna to review'], { cwd: dir, encoding: 'utf8' })
  assert.equal(parked.status, 0, parked.stderr)
  await wait(200)
  assert.equal(boardUrl(dir), url)
  assert.equal((await fetch(url)).status, 200)
})
