#!/usr/bin/env node
// story-loop for Cursor: Cursor runs this for each hook event (cursor/hooks.json). It reads
// Cursor's payload as Claude Code's, runs the same hook.mjs Claude Code, Codex and pi run,
// and answers in Cursor's format, so every guard, the stop gate and the board work unchanged.
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'story-loop', 'scripts', 'hook.mjs')
// Cursor's tools under Claude Code's names. File contents never leave here: only the path does.
const TOOLS = { Shell: 'Bash', Write: 'Write', StrReplace: 'Edit', EditNotebook: 'NotebookEdit', Delete: 'Edit', Read: 'Read' }
const ALLOW = { permission: 'allow' }

// What the hook cannot say on one event is said on a later one: a warning from before a tool
// call goes out with its result, and an agent's id waits for its stop, which names none.
// ponytail: one small file per conversation, read and rewritten whole; two hooks of one
// conversation finishing together can lose one entry (a warning, or a worker left live
// until its run ends). A lock if that is ever seen.
const memo = session => {
  const file = join(tmpdir(), `story-loop-cursor-${String(session).replace(/[^\w-]/g, '')}.json`)
  let data = { warnings: {}, agents: {} }
  try { data = { ...data, ...JSON.parse(readFileSync(file, 'utf8')) } } catch {}
  return { data, save: () => writeFileSync(file, JSON.stringify(data)) }
}

function hook(input) {
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), encoding: 'utf8' })
  let out = {}
  try { out = JSON.parse(r.stdout.trim().split('\n').pop() || '{}') } catch {}
  return { denied: r.status === 2 ? r.stderr.trim() : null, out }
}
const context = out => out.hookSpecificOutput?.additionalContext

export function answer(c) {
  const event = c.hook_event_name
  const session = c.conversation_id ?? c.session_id
  const ti = c.tool_input ?? {}
  const base = {
    harness: 'cursor', session_id: session, model: c.model_id || c.model, transcript_path: c.transcript_path ?? undefined,
    cwd: ti.working_directory || c.cwd || c.workspace_roots?.[0] || process.env.CURSOR_PROJECT_DIR,
  }
  const sub = c.subagent_id ? { agent_id: c.subagent_id, ...(c.subagent_type ? { agent_type: c.subagent_type } : {}), session_id: c.parent_conversation_id ?? session } : {}
  const tool = { tool_name: TOOLS[c.tool_name] ?? c.tool_name, tool_use_id: c.tool_use_id,
    tool_input: { ...ti, ...(ti.file_path ?? ti.path ? { file_path: resolve(base.cwd ?? '.', ti.file_path ?? ti.path) } : {}) } }

  switch (event) {
    case 'preToolUse': {
      // A Task is checked at subagentStart, which names the agent type Cursor resolved.
      if (c.tool_name === 'Task') return ALLOW
      const { denied, out } = hook({ ...base, ...sub, ...tool, hook_event_name: 'PreToolUse' })
      if (denied) return { permission: 'deny', user_message: denied, agent_message: denied }
      if (out.systemMessage && c.tool_use_id) { const m = memo(session); m.data.warnings[c.tool_use_id] = out.systemMessage; m.save() }
      return ALLOW
    }
    case 'postToolUse': case 'postToolUseFailure': {
      const { out } = hook({ ...base, ...sub, ...tool, hook_event_name: event === 'postToolUse' ? 'PostToolUse' : 'PostToolUseFailure',
        error: c.error_message, is_interrupt: c.is_interrupt, duration_ms: c.duration })
      const m = memo(session)
      const warning = m.data.warnings[c.tool_use_id]
      if (warning) { delete m.data.warnings[c.tool_use_id]; m.save() }
      const text = [warning && `Tell the human, in these words: ${warning}`, context(out)].filter(Boolean).join('\n\n')
      return text ? { additional_context: text } : {}
    }
    case 'subagentStart': {
      const brief = String(c.task ?? '')
      const s = { ...base, session_id: c.parent_conversation_id ?? session }
      const { denied } = hook({ ...s, hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: c.tool_call_id,
        tool_input: { subagent_type: c.subagent_type, description: brief.split('\n')[0].slice(0, 80), prompt: brief } })
      if (denied) return { permission: 'deny', user_message: denied }
      hook({ ...s, hook_event_name: 'SubagentStart', agent_id: c.subagent_id, agent_type: c.subagent_type })
      const m = memo(s.session_id)
      ;(m.data.agents[c.subagent_type] ??= []).push(c.subagent_id)
      m.save()
      return ALLOW
    }
    case 'subagentStop': {
      // Cursor's stop names no id: the oldest running agent of the type is the one that stopped.
      // ponytail: two agents of one type ending out of order swap ids on the board.
      const m = memo(session)
      const id = c.subagent_id ?? m.data.agents[c.subagent_type]?.shift()
      m.save()
      hook({ ...base, hook_event_name: 'SubagentStop', agent_id: id, agent_type: c.subagent_type })
      return {}
    }
    case 'stop': {
      // Claude Code runs no Stop hook when the human interrupts; an abort is let go here too.
      if (c.status && c.status !== 'completed') return {}
      const { out } = hook({ ...base, hook_event_name: 'Stop' })
      return out.decision === 'block' ? { followup_message: out.reason } : {}
    }
    case 'sessionStart': {
      const { out } = hook({ ...base, hook_event_name: 'SessionStart', source: 'startup' })
      return context(out) ? { additional_context: context(out) } : {}
    }
    case 'sessionEnd':
      hook({ ...base, hook_event_name: 'SessionEnd', reason: c.reason })
      return {}
  }
  return {}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let c = {}
  try { c = JSON.parse(readFileSync(0, 'utf8') || '{}') } catch {}
  // A broken adapter must not take the session down: a permission hook still answers allow,
  // as hook.mjs's own failures do.
  let out
  try { out = answer(c) } catch (error) { console.error(`story-loop cursor hook: ${error.message}`); out = /^(preToolUse|subagentStart)$/.test(c.hook_event_name) ? ALLOW : {} }
  console.log(JSON.stringify(out))
}
