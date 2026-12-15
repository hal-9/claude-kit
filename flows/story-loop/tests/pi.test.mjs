// The pi adapter: pi/story-loop.ts turns pi's extension events into the hook input
// hook.mjs already reads, so pi runs under the same guards as Claude Code and Codex.
// The extension is loaded here with a stand-in for pi's ExtensionAPI.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { newRun, save, load, writeInbox } from '../skills/story-loop/scripts/loop.mjs'
import { checkAgent } from '../skills/story-loop/scripts/hook.mjs'
import { B } from './helpers.mjs'
import storyLoop, { hookTool, piAgents, AGENT_TOOL } from '../pi/story-loop.ts'

const HERE = fileURLToPath(new URL('..', import.meta.url))
let n = 0
const sid = () => `pi${process.pid}-${n++}`

function runDir(patch = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sl-pi-'))
  mkdirSync(join(root, '.start-story'))
  save(root, { ...newRun('sc-1'), branch: B, ...patch })
  return root
}
const owned = session => ({ owner: { session, since: 'x', heartbeat: Date.now() } })

// One pi session with the extension loaded: its handlers, tools, and what it said.
function piSession({ cwd, session = sid(), model = { provider: 'anthropic', id: 'claude-opus-5-5' }, env = {} }) {
  const saved = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]))
  Object.assign(process.env, env)
  const handlers = {}, tools = {}, sent = [], notes = []
  try {
    storyLoop({
      on: (name, fn) => { handlers[name] = fn },
      registerTool: def => { tools[def.name] = def },
      sendUserMessage: (text, opts) => sent.push({ text, opts }),
      sendMessage: () => {},
    })
  } finally {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v)
  }
  const ctx = {
    cwd, model,
    sessionManager: { getSessionId: () => session, getSessionFile: () => undefined },
    ui: { notify: text => notes.push(text) },
    hasPendingMessages: () => false,
  }
  const fire = (name, event = {}) => handlers[name]?.(event, ctx)
  return { handlers, tools, sent, notes, fire, session, ctx }
}
const bash = command => ({ toolName: 'bash', toolCallId: 't1', input: { command } })

test('pi tool calls are read in Claude Code\'s vocabulary', () => {
  assert.deepEqual(hookTool('bash', { command: 'ls' }), { tool_name: 'Bash', tool_input: { command: 'ls' } })
  assert.deepEqual(hookTool('edit', { path: 'a.rb', oldText: 'x' }), { tool_name: 'Edit', tool_input: { file_path: 'a.rb' } })
  assert.deepEqual(hookTool('write', { path: 'b.rb', content: 'secret' }), { tool_name: 'Write', tool_input: { file_path: 'b.rb' } })
  assert.deepEqual(hookTool('read', { path: 'c.rb' }), { tool_name: 'Read', tool_input: { file_path: 'c.rb' } })
  assert.deepEqual(hookTool(AGENT_TOOL, { agent: 'worker-large', description: 'fix it', task: 'the brief' }),
    { tool_name: 'Agent', tool_input: { subagent_type: 'worker-large', description: 'fix it', prompt: 'the brief' } })
  assert.deepEqual(hookTool('grep', { pattern: 'x' }), { tool_name: 'grep', tool_input: { pattern: 'x' } })
})

test('pi: pushes and merges are guarded during a run, ordinary commands pass', async () => {
  const s = piSession({ cwd: null })
  const root = runDir(owned(s.session))
  s.ctx.cwd = root
  const denied = await s.fire('tool_call', bash('gh pr merge 1'))
  assert.equal(denied?.block, true)
  assert.match(denied.reason, /story-loop/)
  assert.equal(await s.fire('tool_call', bash('node loop.mjs status')), undefined)
})

test('pi: the stop gate sends the conductor back to work; another session is left alone', async () => {
  const s = piSession({ cwd: null })
  const root = runDir(owned(s.session))
  s.ctx.cwd = root
  await s.fire('agent_settled')
  assert.equal(s.sent.length, 1)
  assert.ok(s.sent[0].text.length > 0)
  assert.equal(load(root).stop_blocks, 1)

  const other = piSession({ cwd: root })
  await other.fire('agent_settled')
  assert.equal(other.sent.length, 0)
})

test('pi: a run started on an untested model warns the human; a tested one is quiet', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sl-pi-model-'))
  const grok = piSession({ cwd: root, model: { provider: 'xai', id: 'grok-5' } })
  await grok.fire('session_start', { reason: 'startup' })
  await grok.fire('tool_call', bash('node /x/scripts/loop.mjs init SC-1'))
  assert.match(grok.notes.join('\n'), /tested with opus.*grok-5/)

  const opus = piSession({ cwd: root })
  await opus.fire('session_start', { reason: 'startup' })
  await opus.fire('tool_call', bash('node /x/scripts/loop.mjs init SC-1'))
  assert.deepEqual(opus.notes, [])

  // A switch during a run is warned about too; pi cannot refuse one.
  opus.ctx.cwd = runDir(owned(opus.session))
  await opus.fire('model_select', { model: { provider: 'xai', id: 'grok-5' } })
  assert.equal(opus.notes.length, 1)
  assert.match(opus.notes[0], /tested with opus.*grok-5/)
})

test('pi: work is delegated to story-loop\'s pi agents by role name', async () => {
  for (const name of ['worker-small', 'worker-medium', 'worker-large', 'worker-max', 'verifier', 'angle', 'advisor'])
    assert.equal(checkAgent({ subagent_type: name }, 'grok-5', 'pi'), null, name)
  assert.match(checkAgent({ subagent_type: 'worker-opus' }, 'claude-opus-5-5', 'pi'), /worker-large/)

  const s = piSession({ cwd: null })
  const root = runDir(owned(s.session))
  s.ctx.cwd = root
  const call = agent => s.fire('tool_call', { toolName: AGENT_TOOL, toolCallId: 'a1', input: { agent, description: 'verify', task: 'brief' } })
  assert.equal((await call('worker-opus'))?.block, true)
  assert.equal(await call('verifier'), undefined)
  assert.match(readFileSync(join(root, '.start-story', 'spawns.jsonl'), 'utf8'), /"agent":"verifier","title":"verify"/)
})

test('pi: a worker runs under the conductor\'s session and never holds the stop gate', async () => {
  const conductor = sid()
  const root = runDir(owned(conductor))
  const w = piSession({ cwd: root, env: { STORY_LOOP_PI_PARENT: conductor, STORY_LOOP_PI_AGENT: 'worker-large', STORY_LOOP_PI_AGENT_ID: 'w1' } })
  assert.equal(w.tools[AGENT_TOOL], undefined, 'workers start no further agents')
  assert.equal(w.handlers.agent_settled, undefined)
  assert.equal((await w.fire('tool_call', bash('git push origin HEAD')))?.block, true)
  assert.equal(await w.fire('tool_call', { toolName: 'edit', toolCallId: 'e1', input: { path: join(root, 'a.rb') } }), undefined)
})

test('pi: board notes reach the conductor with its next tool result', async () => {
  const s = piSession({ cwd: null })
  const root = runDir(owned(s.session))
  s.ctx.cwd = root
  writeInbox(root, load(root), [{ id: 'n1', kind: 'note', text: 'use the blue button', status: 'queued' }])
  const patched = await s.fire('tool_result', { toolName: 'bash', toolCallId: 't1', input: { command: 'ls' }, content: [{ type: 'text', text: 'a.txt' }], isError: false })
  const text = patched?.content?.map(c => c.text).join('\n') ?? ''
  assert.match(text, /a\.txt/)
  assert.match(text, /blue button/)
})

test('pi agents come from agents/*.md under their role names, on the session model unless configured', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sl-pi-cfg-'))
  const agents = piAgents(join(dir, 'missing.json'))
  assert.deepEqual(Object.keys(agents).sort(), ['advisor', 'angle', 'verifier', 'worker-large', 'worker-max', 'worker-medium', 'worker-small'])
  assert.match(agents['worker-large'].systemPrompt, /You are a worker in a story-loop run/)
  assert.equal(agents['worker-large'].model, undefined)
  assert.equal(agents['worker-large'].thinking, 'high')
  assert.equal(agents['worker-max'].thinking, 'xhigh')
  assert.deepEqual(agents.advisor.tools, ['read', 'grep', 'find', 'ls'])
  assert.equal(agents['worker-large'].tools, undefined)

  const config = join(dir, 'story-loop.json')
  writeFileSync(config, JSON.stringify({ models: { advisor: 'anthropic/claude-fable-5-2', 'worker-small': 'xai/grok-5-mini' } }))
  const configured = piAgents(config)
  assert.equal(configured.advisor.model, 'anthropic/claude-fable-5-2')
  assert.equal(configured['worker-small'].model, 'xai/grok-5-mini')
  assert.equal(configured['worker-large'].model, undefined)
})

test('pi: the skill\'s ${CLAUDE_SKILL_DIR} resolves in shell commands, and the package declares both parts', () => {
  piSession({ cwd: tmpdir() })
  assert.equal(process.env.CLAUDE_SKILL_DIR, join(HERE, 'skills', 'story-loop'))
  const pkg = JSON.parse(readFileSync(join(HERE, 'package.json'), 'utf8'))
  assert.ok(pkg.keywords.includes('pi-package'))
  for (const path of [...pkg.pi.extensions, ...pkg.pi.skills]) assert.ok(existsSync(join(HERE, path)), path)
  assert.match(readFileSync(join(HERE, 'skills', 'story-loop', 'SKILL.md'), 'utf8'), /harness\/pi\.md/)
  const skill = readFileSync(join(HERE, 'skills', 'story-loop', 'harness', 'pi.md'), 'utf8')
  assert.match(skill, /# On pi/)
  for (const name of ['worker-small', 'worker-large', 'advisor', AGENT_TOOL]) assert.match(skill, new RegExp(name))
})
