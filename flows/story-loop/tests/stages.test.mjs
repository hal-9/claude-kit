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
const SKILL_MAX_LINES = 540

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

test('LOOP start prints the stage file, and status names the file of what is next', () => {
  const { dir } = repo()
  withRun(dir)
  const start = spawnSync('node', [LOOP, 'start', 'contract'], { cwd: dir, encoding: 'utf8' })
  assert.equal(start.status, 0, start.stderr)
  assert.ok(start.stdout.includes(`Read ${stageFile('contract')} before working on contract`), start.stdout)
  const status = spawnSync('node', [LOOP, 'status'], { cwd: dir, encoding: 'utf8' })
  assert.ok(status.stdout.includes(`read before working on contract: ${stageFile('contract')}`), status.stdout)
})
