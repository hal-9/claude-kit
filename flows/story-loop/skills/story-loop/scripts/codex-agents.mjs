#!/usr/bin/env node
// Codex CLI does not load a plugin's agents/*.md, so story-loop's agents are written as
// Codex agent files: one TOML per agent, under the Codex name and model in graph.json
// (models.codex.agents). The instructions and effort come from the agent's own .md.
//   node codex-agents.mjs [--dir <dir>]   default: $CODEX_HOME/agents, else ~/.codex/agents
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GRAPH } from './loop.mjs'

const AGENTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'agents')
const flag = process.argv.indexOf('--dir')
const dir = flag > 0 ? process.argv[flag + 1] : join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'agents')

mkdirSync(dir, { recursive: true })
for (const [claude, { name, model }] of Object.entries(GRAPH.models.codex.agents)) {
  const [, head, body] = readFileSync(join(AGENTS, `${claude}.md`), 'utf8').match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/)
  const meta = Object.fromEntries(head.split('\n').map(l => l.match(/^(\w+):\s*(.*)$/)?.slice(1)).filter(Boolean))
  // An agent limited to reading tools stays read-only; one with no tools line has them all.
  const readOnly = meta.tools && !/\b(Edit|Write|Bash)\b/.test(meta.tools)
  // JSON strings are valid TOML basic strings.
  const toml = [
    `name = ${JSON.stringify(name)}`,
    `description = ${JSON.stringify(meta.description.replace(`(${meta.model}, `, `(${model}, `))}`,
    `model = ${JSON.stringify(model)}`,
    `model_reasoning_effort = ${JSON.stringify(meta.effort)}`,
    `sandbox_mode = ${JSON.stringify(readOnly ? 'read-only' : 'workspace-write')}`,
    `developer_instructions = ${JSON.stringify(body.trim())}`,
  ].join('\n') + '\n'
  writeFileSync(join(dir, `${name}.toml`), toml)
}
console.log(`story-loop: wrote ${Object.keys(GRAPH.models.codex.agents).length} Codex agents to ${dir}`)
