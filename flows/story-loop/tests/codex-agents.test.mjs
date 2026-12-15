import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('../skills/story-loop/scripts/codex-agents.mjs', import.meta.url))

test('codex-agents writes one Codex agent per story-loop agent, on its Codex name and model', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sl-codex-agents-'))
  const out = spawnSync('node', [SCRIPT, '--dir', dir], { encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(readdirSync(dir).sort(), ['advisor-sol.toml', 'angle-astra.toml', 'angle-sol.toml', 'verifier-sol.toml', 'worker-astra.toml', 'worker-luna.toml', 'worker-sol-max.toml', 'worker-sol.toml'])
  const luna = readFileSync(join(dir, 'worker-luna.toml'), 'utf8')
  assert.match(luna, /^name = "worker-luna"$/m)
  assert.match(luna, /^model = "gpt-6-luna"$/m)
  assert.match(luna, /^model_reasoning_effort = "medium"$/m)
  assert.match(luna, /^sandbox_mode = "workspace-write"$/m)
  assert.match(luna, /story-loop worker \(gpt-6-luna, medium effort\)/, 'the description names the model that runs')
  assert.match(luna, /You are a worker in a story-loop run/, 'the instructions are the agent body')
  const advisor = readFileSync(join(dir, 'advisor-sol.toml'), 'utf8')
  assert.match(advisor, /^model = "gpt-6\.2-sol"$/m)
  assert.match(advisor, /^sandbox_mode = "read-only"$/m, 'a read-only agent stays read-only')
  assert.match(readFileSync(join(dir, 'worker-sol-max.toml'), 'utf8'), /^model_reasoning_effort = "max"$/m)
})

test('SKILL.md sends a Codex conductor to harness/codex.md, which names its agents and how to install them', () => {
  const skill = readFileSync(fileURLToPath(new URL('../skills/story-loop/SKILL.md', import.meta.url)), 'utf8')
  assert.match(skill, /harness\/codex\.md/, 'SKILL.md names the Codex file')
  const section = readFileSync(fileURLToPath(new URL('../skills/story-loop/harness/codex.md', import.meta.url)), 'utf8')
  const graph = JSON.parse(readFileSync(fileURLToPath(new URL('../skills/story-loop/scripts/graph.json', import.meta.url)), 'utf8'))
  for (const [claude, { name }] of Object.entries(graph.models.codex.agents)) {
    assert.ok(section.includes(`\`${claude}\``) && section.includes(`\`${name}\``), `maps ${claude} to ${name}`)
  }
  assert.match(section, /codex-agents\.mjs/)
  assert.match(section, /claude -p/, 'Claude is the other-vendor reviewer')
})
