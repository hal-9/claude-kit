#!/usr/bin/env node
// Writes cursor/agents/: story-loop's agents (agents/*.md) as Cursor subagents, named
// story-loop-<role> by the role names in graph.json (models.pi.agents). They run on the
// chat's model (`model: inherit`); a read-only agent stays read-only. Run after changing agents/*.md.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GRAPH } from '../skills/story-loop/scripts/loop.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const dir = join(ROOT, 'cursor', 'agents')
mkdirSync(dir, { recursive: true })
for (const [claude, role] of Object.entries(GRAPH.models.pi.agents)) {
  const [, head, body] = readFileSync(join(ROOT, 'agents', `${claude}.md`), 'utf8').match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/)
  const meta = Object.fromEntries(head.split('\n').map(l => l.match(/^(\w+):\s*(.*)$/)?.slice(1)).filter(Boolean))
  const name = `story-loop-${role}`
  const front = [
    `name: ${name}`,
    `description: ${meta.description.replace(`(${meta.model}, `, '(')}`,
    'model: inherit',
    ...(meta.tools && !/\b(Edit|Write|Bash)\b/.test(meta.tools) ? ['readonly: true'] : []),
  ]
  writeFileSync(join(dir, `${name}.md`), `---\n${front.join('\n')}\n---\n${body}`)
}
console.log(`story-loop: wrote ${Object.keys(GRAPH.models.pi.agents).length} Cursor agents to ${dir}`)
