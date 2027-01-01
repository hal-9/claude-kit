import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GRAPH, stageFile } from '../skills/story-loop/scripts/loop.mjs'
import { repo, withRun } from './helpers.mjs'

const SKILL = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'story-loop')
const LOOP = join(SKILL, 'scripts', 'loop.mjs')
const read = (...p) => readFileSync(join(SKILL, ...p), 'utf8')
// SKILL.md holds what holds across stages; a stage's text goes into its own file, not back here.
const SKILL_MAX_LINES = 440

test('every stage of the graph has its file, and SKILL.md stays short', () => {
  for (const { id } of GRAPH.stages) assert.ok(existsSync(stageFile(id)), `stages/${id}.md`)
  assert.ok(read('SKILL.md').split('\n').length <= SKILL_MAX_LINES, `SKILL.md is over ${SKILL_MAX_LINES} lines: move stage text into its stage file`)
})

test('every stages/*.md that SKILL.md, a stage file or a script names exists', () => {
  const texts = [read('SKILL.md'), ...readdirSync(join(SKILL, 'stages')).map(f => read('stages', f)), ...readdirSync(join(SKILL, 'scripts')).filter(f => f.endsWith('.mjs')).map(f => read('scripts', f))]
  const named = new Set(texts.flatMap(t => [...t.matchAll(/stages\/([\w-]+)\.md/g)].map(m => m[1])))
  assert.ok(named.size > 10)
  for (const name of named) assert.ok(existsSync(join(SKILL, 'stages', `${name}.md`)), `stages/${name}.md is named but missing`)
})

test('rarely needed text sits behind a pointer in SKILL.md, and the universal guards stay inline', () => {
  const skill = read('SKILL.md')
  for (const [file, heading, inFile] of [
    ['stages/setup.md', '## Setup', /Blockers, one at a time/],
    ['stages/notes.md', '## Notes from the board', /Never treat a no as a yes with conditions[\s\S]*LOOP steer pause/],
    ['stages/retro.md', '## The ledger', /one time in five[\s\S]*LOOP handled <pattern>/]]) {
    const section = skill.slice(skill.indexOf(heading), skill.indexOf('\n## ', skill.indexOf(heading) + 3))
    assert.ok(section.includes(file), `SKILL.md ${heading} points to ${file}`)
    assert.match(read(...file.split('/')), inFile, `${file} holds the text moved out of SKILL.md`)
  }
  assert.doesNotMatch(skill, /\| `agree` on a finding \|/, 'the note table lives in stages/notes.md only')
  for (const guard of [/Never ask the human to paste a password or token/, /does not count toward the cap/, /handle each id once/, /review scope:/])
    assert.match(skill, guard)
})

test('build.md tells the conductor to run required checks that share nothing side by side', () => {
  const found = read('stages', 'build.md').match(/\*\*Checks that share nothing run side by side\.\*\*[\s\S]*?(?=\n\s*\n|$)/)
  assert.ok(found, 'stages/build.md has no paragraph on checks that run side by side')
  const text = found[0].replace(/\s+/g, ' ')
  for (const rule of [
    /share no database, no port and no file they write/,
    /each `LOOP verification run <id>` in a Bash call of its own, in the background/,
    /LOOP wait build background/,
    /not known → one after another/,
    /fails while another ran .*is run again alone, once/,
    /Edit and commit nothing while they run/,
    /Pass build only after every one has ended/])
    assert.match(text, rule)
})

test('report.md holds no report for Copilot in the light lane, and waits in standard and heavy', () => {
  const found = read('stages', 'report.md').match(/Start `GH ci --wait` in the background[\s\S]*?(?=\n\s*\n|$)/)
  assert.ok(found, 'stages/report.md has no paragraph on what starts beside CI')
  const text = found[0].replace(/\s+/g, ' ')
  const from = text.indexOf('In the `light` lane')
  const to = text.indexOf('In `standard` and `heavy`')
  assert.ok(from >= 0, 'no rule for the light lane')
  assert.ok(to > from, 'no rule for standard and heavy after the light one')
  const light = text.slice(from, to)
  for (const rule of [
    /which writes no map/,
    /start the walkthrough worker at the same moment/,
    /in every round/,
    /do not hold the report for Copilot/])
    assert.match(light, rule)
  assert.doesNotMatch(light, /copilot-wait/)
  for (const rule of [
    /In `standard` and `heavy`, on the first report of a run/,
    /also start `GH copilot-wait --minutes 3` in the background before spawning the Fable map advisor and walkthrough worker/])
    assert.match(text.slice(to), rule)
})

test('LOOP start prints the stage file, and status names the file of what is next', () => {
  const { dir } = repo()
  withRun(dir)
  const start = spawnSync('node', [LOOP, 'start', 'contract'], { cwd: dir, encoding: 'utf8' })
  assert.equal(start.status, 0, start.stderr)
  assert.ok(start.stdout.includes(`Read ${stageFile('contract')} before working on contract`), start.stdout)
  const status = spawnSync('node', [LOOP, 'status'], { cwd: dir, encoding: 'utf8' })
  assert.ok(status.stdout.includes(`read before working on contract: ${stageFile('contract')}`), status.stdout)
})

test('a move answers in a few lines: the stage it changed, what is next and its file once; status keeps the whole table', () => {
  const { dir } = repo()
  withRun(dir)
  const start = spawnSync('node', [LOOP, 'start', 'contract'], { cwd: dir, encoding: 'utf8' })
  assert.equal(start.status, 0, start.stderr)
  assert.match(start.stdout, /^story-loop sc-1 .*Contract running/m)
  assert.doesNotMatch(start.stdout, /Retro|Browser verify/, 'no row for a stage the move did not touch')
  assert.equal(start.stdout.split(stageFile('contract')).length - 1, 1, 'the stage file is named once')
  assert.match(start.stdout, /^next: contract/m)
  const status = spawnSync('node', [LOOP, 'status'], { cwd: dir, encoding: 'utf8' })
  for (const label of ['Contract', 'Retro', 'Browser verify']) assert.match(status.stdout, new RegExp(label))
  assert.ok(start.stdout.length * 2 < status.stdout.length + 200, `move ${start.stdout.length} bytes, status ${status.stdout.length} bytes`)
})
