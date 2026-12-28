// The Cursor adapter: cursor/hook.mjs reads Cursor's hook payloads as Claude Code's, runs
// hook.mjs on them and answers in Cursor's format. Driven here the way Cursor drives it:
// one process per event, the payload on stdin, the answer on stdout.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { newRun, save, load, writeInbox, GRAPH } from '../skills/story-loop/scripts/loop.mjs'
import { checkAgent } from '../skills/story-loop/scripts/hook.mjs'
import { B } from './helpers.mjs'

const HERE = fileURLToPath(new URL('..', import.meta.url))
const ADAPTER = join(HERE, 'cursor', 'hook.mjs')
const ROLES = Object.values(GRAPH.models.pi.agents)
let n = 0
const sid = () => `cur${process.pid}-${n++}`

function runDir(patch = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sl-cursor-'))
  mkdirSync(join(root, '.start-story'))
  save(root, { ...newRun('sc-1'), branch: B, ...patch })
  return root
}
const owned = session => ({ owner: { session, since: 'x', heartbeat: Date.now() } })

// One Cursor hook call: what Cursor reads back from stdout.
function cursor(event, payload) {
  const r = spawnSync(process.execPath, [ADAPTER], {
    input: JSON.stringify({ hook_event_name: event, cursor_version: '3.1.0', model: 'claude-opus-5-5', ...payload }),
    encoding: 'utf8',
  })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout.trim() ? JSON.parse(r.stdout) : {}
}
const shell = (session, root, command, id = 't1') =>
  cursor('preToolUse', { conversation_id: session, cwd: root, workspace_roots: [root], tool_name: 'Shell', tool_use_id: id, tool_input: { command, working_directory: root } })

test('Cursor: pushes and merges are refused during a run with story-loop\'s reason; anything else is allowed in so many words', () => {
  const s = sid()
  const root = runDir(owned(s))
  const denied = shell(s, root, 'gh pr merge 1')
  assert.equal(denied.permission, 'deny')
  assert.match(denied.agent_message, /story-loop/)
  assert.match(denied.user_message, /story-loop/)
  // Cursor blocks a permission hook that answers nothing valid, so an allow is always spelled out.
  assert.deepEqual(shell(s, root, 'node loop.mjs status'), { permission: 'allow' })
  assert.deepEqual(shell(s, mkdtempSync(join(tmpdir(), 'sl-cursor-none-')), 'git push'), { permission: 'allow' })
})

test('Cursor: delegation is checked when a subagent starts; only story-loop\'s Cursor agents run', () => {
  for (const role of ROLES) assert.equal(checkAgent({ subagent_type: `story-loop-${role}` }, 'grok-5', 'cursor'), null, role)
  assert.match(checkAgent({ subagent_type: 'generalPurpose' }, 'grok-5', 'cursor'), /story-loop-worker-large/)

  const s = sid()
  const root = runDir(owned(s))
  const start = (type, id) => cursor('subagentStart', { conversation_id: s, workspace_roots: [root], subagent_id: id, subagent_type: type, task: 'Verify the checks in the brief\nmore', parent_conversation_id: s, tool_call_id: `tc-${id}` })
  const refused = start('generalPurpose', 'g1')
  assert.equal(refused.permission, 'deny')
  assert.match(refused.user_message, /story-loop-verifier/)
  assert.deepEqual(start('story-loop-verifier', 'v1'), { permission: 'allow' })
  assert.ok('v1' in load(root).live_workers, 'a running worker lets the conductor wait')
  const events = readFileSync(join(root, '.start-story', 'events.jsonl'), 'utf8')
  assert.match(events, /"phase":"start".*"agent":"story-loop-verifier".*"agent_id":"v1"/)
  assert.match(events, /Verify the checks in the brief/)

  // Cursor's subagentStop names no id: the oldest running agent of that type is the one that stopped.
  cursor('subagentStop', { conversation_id: s, workspace_roots: [root], subagent_type: 'story-loop-verifier', status: 'completed', task: 'x' })
  assert.deepEqual(load(root).live_workers, {})
  // A Task call itself is left to subagentStart, which sees the type Cursor resolved.
  assert.deepEqual(cursor('preToolUse', { conversation_id: s, cwd: root, tool_name: 'Task', tool_use_id: 't9', tool_input: {} }), { permission: 'allow' })
})

test('Cursor: the stop gate sends the conductor back with a follow-up; an abort, or another session, is let go', () => {
  const s = sid()
  const root = runDir(owned(s))
  const stop = (session, status = 'completed') => cursor('stop', { conversation_id: session, workspace_roots: [root], status, loop_count: 0 })
  assert.ok(stop(s).followup_message.length > 0)
  assert.equal(load(root).stop_blocks, 1)
  assert.deepEqual(stop(s, 'aborted'), {})
  assert.deepEqual(stop(sid()), {})
  assert.equal(load(root).stop_blocks, 1)
})

test('Cursor: board notes reach the conductor as context after its next tool call', () => {
  const s = sid()
  const root = runDir(owned(s))
  writeInbox(root, load(root), [{ id: 'n1', kind: 'note', text: 'use the blue button', status: 'queued' }])
  const out = cursor('postToolUse', { conversation_id: s, cwd: root, tool_name: 'Shell', tool_use_id: 't1', tool_input: { command: 'ls' }, tool_output: '{"exitCode":0}', duration: 5 })
  assert.match(out.additional_context, /blue button/)
})

test('Cursor: a run started on an untested model is told to the conductor to pass on; a tested one is quiet', () => {
  for (const [model, warned] of [['grok-5', true], ['claude-opus-5-5', false]]) {
    const s = sid()
    const root = mkdtempSync(join(tmpdir(), 'sl-cursor-model-'))
    cursor('sessionStart', { conversation_id: s, session_id: s, workspace_roots: [root], model, composer_mode: 'agent' })
    const id = `init-${s}`
    assert.deepEqual(cursor('preToolUse', { conversation_id: s, cwd: root, model, tool_name: 'Shell', tool_use_id: id, tool_input: { command: 'node /x/scripts/loop.mjs init SC-1' } }), { permission: 'allow' })
    const out = cursor('postToolUse', { conversation_id: s, cwd: root, model, tool_name: 'Shell', tool_use_id: id, tool_input: { command: 'node /x/scripts/loop.mjs init SC-1' }, tool_output: '{}' })
    if (warned) assert.match(out.additional_context, /Tell the human.*tested with opus.*grok-5/s)
    else assert.equal(out.additional_context, undefined)
  }
})

test('Cursor: a session opened on a checkout with a run in progress is told how to take it over', () => {
  const root = runDir(owned('someone-else'))
  const out = cursor('sessionStart', { conversation_id: sid(), session_id: 'x', workspace_roots: [root], composer_mode: 'agent' })
  assert.match(out.additional_context, /loop\.mjs acquire/)
})

test('Cursor agents mirror agents/*.md under story-loop-<role>, on the chat\'s model, read-only where the original is', () => {
  const dir = join(HERE, 'cursor', 'agents')
  assert.deepEqual(readdirSync(dir).sort(), ROLES.map(r => `story-loop-${r}.md`).sort())
  for (const [claude, role] of Object.entries(GRAPH.models.pi.agents)) {
    const split = file => readFileSync(file, 'utf8').match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/)
    const [, head, body] = split(join(dir, `story-loop-${role}.md`))
    const [, claudeHead, claudeBody] = split(join(HERE, 'agents', `${claude}.md`))
    assert.equal(body, claudeBody, `${role}: run node cursor/agents.mjs after changing agents/${claude}.md`)
    assert.match(head, new RegExp(`^name: story-loop-${role}$`, 'm'))
    assert.match(head, /^model: inherit$/m)
    assert.equal(/^readonly: true$/m.test(head), /^tools: Read, Grep, Glob$/m.test(claudeHead), role)
    assert.doesNotMatch(head, /\((opus|sonnet|haiku|fable), /, `${role}: the description names no model`)
  }
})

test('Cursor: the plugin declares its hooks, agents and skill, and SKILL.md has its swaps', () => {
  const manifest = JSON.parse(readFileSync(join(HERE, '.cursor-plugin', 'plugin.json'), 'utf8'))
  assert.equal(manifest.name, 'story-loop')
  assert.equal(manifest.version, JSON.parse(readFileSync(join(HERE, '.claude-plugin', 'plugin.json'), 'utf8')).version, 'bump both manifests together')
  for (const path of [manifest.hooks, manifest.agents, manifest.skills]) assert.ok(existsSync(join(HERE, path)), path)
  const { hooks } = JSON.parse(readFileSync(join(HERE, manifest.hooks), 'utf8'))
  for (const event of ['sessionStart', 'sessionEnd', 'preToolUse', 'postToolUse', 'postToolUseFailure', 'subagentStart', 'subagentStop', 'stop'])
    assert.match(hooks[event]?.[0]?.command ?? '', /\$\{CURSOR_PLUGIN_ROOT\}\/cursor\/hook\.mjs/, event)
  assert.match(readFileSync(join(HERE, 'skills', 'story-loop', 'SKILL.md'), 'utf8'), /harness\/cursor\.md/)
  const skill = readFileSync(join(HERE, 'skills', 'story-loop', 'harness', 'cursor.md'), 'utf8')
  assert.match(skill, /# On Cursor/)
  for (const role of ROLES) assert.match(skill, new RegExp(`story-loop-${role}`))
})
