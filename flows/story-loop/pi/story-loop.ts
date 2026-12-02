// story-loop for pi (https://pi.dev): pi's extension events are handed to the same hook.mjs
// Claude Code and Codex run, in Claude Code's vocabulary, so every guard, the stop gate and
// the board work unchanged. pi has no agents of its own: story_loop_agent runs story-loop's
// agents (agents/*.md, under role names) as child pi processes, which load this extension
// too and are guarded as workers of the conductor's session.
//   install: pi install <path to flows/story-loop>
//   models:  ~/.pi/agent/story-loop.json  { "models": { "advisor": "anthropic/claude-fable-5-2", ... } }
//            a role without a model runs on the session's model
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SKILL = join(ROOT, 'skills', 'story-loop')
const HOOK = join(SKILL, 'scripts', 'hook.mjs')
const GRAPH = JSON.parse(readFileSync(join(SKILL, 'scripts', 'graph.json'), 'utf8'))
const CONFIG = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), 'story-loop.json')
export const AGENT_TOOL = 'story_loop_agent'

// pi's tools under Claude Code's names. File contents never leave here: only the path does.
const FILE_TOOLS: Record<string, string> = { edit: 'Edit', write: 'Write', read: 'Read' }
export function hookTool(tool: string, input: any = {}) {
  if (tool === 'bash') return { tool_name: 'Bash', tool_input: { command: input.command } }
  if (FILE_TOOLS[tool]) return { tool_name: FILE_TOOLS[tool], tool_input: { file_path: input.path } }
  if (tool === AGENT_TOOL) return { tool_name: 'Agent', tool_input: { subagent_type: input.agent, description: input.description, prompt: input.task } }
  return { tool_name: tool, tool_input: input }
}

// story-loop's agents under their pi role names (graph.json models.pi), each on the model the
// human configured for its role, else the session's. Effort becomes pi's thinking level.
const THINKING: Record<string, string> = { low: 'low', medium: 'medium', high: 'high', max: 'xhigh' }
export function piAgents(config = CONFIG) {
  let models: Record<string, string> = {}
  try { models = JSON.parse(readFileSync(config, 'utf8')).models ?? {} } catch (error: any) {
    if (error.code !== 'ENOENT') throw new Error(`story-loop: ${config} is unreadable (${error.message})`)
  }
  return Object.fromEntries(Object.entries(GRAPH.models.pi.agents as Record<string, string>).map(([claude, name]) => {
    const [, head, body] = readFileSync(join(ROOT, 'agents', `${claude}.md`), 'utf8').match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/)!
    const meta = Object.fromEntries(head.split('\n').map(l => l.match(/^(\w+):\s*(.*)$/)?.slice(1)).filter(Boolean) as string[][])
    // An agent limited to reading tools stays read-only; one with no tools line has them all.
    const readOnly = meta.tools && !/\b(Edit|Write|Bash)\b/.test(meta.tools)
    return [name, {
      description: meta.description.replace(`(${meta.model}, `, '('),
      systemPrompt: body.trim(),
      model: models[name],
      thinking: THINKING[meta.effort] ?? meta.effort,
      tools: readOnly ? ['read', 'grep', 'find', 'ls'] : undefined,
    }]
  }))
}

type HookResult = { status: number, stdout: string, stderr: string, out: any }
// A broken hook must not take the session down: only a deliberate refusal (exit 2) blocks.
function runHook(input: object): Promise<HookResult> {
  return new Promise(resolve => {
    const child = spawn('node', [HOOK], { cwd: (input as any).cwd || undefined, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.on('error', error => { stderr += error.message })
    child.on('close', status => {
      let out = {}
      try { out = JSON.parse(stdout.trim().split('\n').at(-1) || '{}') } catch { /* not a decision */ }
      resolve({ status: status ?? 0, stdout, stderr, out })
    })
    child.stdin.end(JSON.stringify(input))
  })
}

// The pi that is running this extension, so a child runs the same version.
function piCommand(): [string, string[]] {
  const script = process.argv[1]
  if (script && !script.startsWith('/$bunfs/') && existsSync(script)) return [process.execPath, [script]]
  return /^(node|bun)(\.exe)?$/i.test(basename(process.execPath)) ? ['pi', []] : [process.execPath, []]
}

// One agent as a child pi in JSON mode; its report is its last assistant text.
function runAgent(agent: any, task: string, opts: { cwd: string, model?: string, env: Record<string, string>, signal?: AbortSignal }) {
  const dir = mkdtempSync(join(tmpdir(), 'story-loop-pi-'))
  const prompt = join(dir, 'agent.md')
  writeFileSync(prompt, agent.systemPrompt)
  const args = ['--mode', 'json', '-p', '--no-session', '--append-system-prompt', prompt]
  if (opts.model) args.push('--model', opts.model)
  if (agent.thinking) args.push('--thinking', agent.thinking)
  if (agent.tools) args.push('--tools', agent.tools.join(','))
  args.push(`Task: ${task}`)
  return new Promise<{ code: number, text: string, stderr: string }>(resolve => {
    const [command, pre] = piCommand()
    const child = spawn(command, [...pre, ...args], { cwd: opts.cwd, env: { ...process.env, ...opts.env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let buffer = '', text = '', stderr = ''
    const read = (line: string) => {
      try {
        const event = JSON.parse(line)
        if (event.type !== 'message_end' || event.message?.role !== 'assistant') return
        const said = (event.message.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n')
        if (said) text = said
      } catch { /* not an event */ }
    }
    child.stdout.on('data', d => { buffer += d; const lines = buffer.split('\n'); buffer = lines.pop() ?? ''; lines.forEach(read) })
    child.stderr.on('data', d => { stderr += d })
    const abort = () => child.kill('SIGTERM')
    opts.signal?.addEventListener('abort', abort, { once: true })
    child.on('error', error => { stderr += error.message })
    child.on('close', code => {
      if (buffer) read(buffer)
      opts.signal?.removeEventListener('abort', abort)
      rmSync(dir, { recursive: true, force: true })
      resolve({ code: code ?? 1, text, stderr })
    })
  })
}

const text = (content: any[] = []) => content.filter(c => c.type === 'text').map(c => c.text).join('\n')

export default function storyLoop(pi: ExtensionAPI) {
  // SKILL.md names its scripts by ${CLAUDE_SKILL_DIR}; pi's shell inherits this process's env.
  process.env.CLAUDE_SKILL_DIR = SKILL
  // A child started by story_loop_agent is a worker of its conductor's session.
  const parent = process.env.STORY_LOOP_PI_PARENT
  const worker = parent ? { agent_type: process.env.STORY_LOOP_PI_AGENT, agent_id: process.env.STORY_LOOP_PI_AGENT_ID } : null
  const session = (ctx: any) => parent ?? ctx.sessionManager.getSessionId()
  const fire = async (ctx: any, input: object) => {
    const result = await runHook({
      harness: 'pi', cwd: ctx.cwd, session_id: session(ctx),
      ...(worker ?? { transcript_path: ctx.sessionManager.getSessionFile() }), ...input,
    })
    if (result.out.systemMessage) ctx.ui.notify(result.out.systemMessage, 'info')
    return result
  }

  pi.on('tool_call', async (event: any, ctx: any) => {
    const result = await fire(ctx, { hook_event_name: 'PreToolUse', tool_use_id: event.toolCallId, ...hookTool(event.toolName, event.input) })
    if (result.status === 2) return { block: true, reason: result.stderr.trim() }
  })
  pi.on('tool_result', async (event: any, ctx: any) => {
    const failed = Boolean(event.isError)
    const result = await fire(ctx, {
      hook_event_name: failed ? 'PostToolUseFailure' : 'PostToolUse', tool_use_id: event.toolCallId,
      ...hookTool(event.toolName, event.input), ...(failed ? { error: text(event.content) } : {}),
    })
    // Notes typed on the board ride along with the conductor's next tool result.
    const notes = result.out.hookSpecificOutput?.additionalContext
    if (notes) return { content: [...(event.content ?? []), { type: 'text', text: notes }] }
  })
  if (worker) return

  // A run waiting in this checkout is told to the next prompt.
  let pending: string[] = []
  pi.on('session_start', async (event: any, ctx: any) => {
    const result = await fire(ctx, { hook_event_name: 'SessionStart', source: event.reason, model: ctx.model?.id })
    const told = result.out.hookSpecificOutput?.additionalContext
    if (told) pending.push(told)
  })
  pi.on('before_agent_start', async () => {
    if (!pending.length) return
    const content = pending.join('\n\n')
    pending = []
    return { message: { customType: 'story-loop', content, display: true } }
  })
  // pi cannot refuse a model switch; the hook only warns about one anyway.
  pi.on('model_select', async (event: any, ctx: any) => {
    const to = event.model?.id
    await fire(ctx, { hook_event_name: 'PreModelSwitch', to_model: to })
    await fire(ctx, { hook_event_name: 'PostModelSwitch', to_model: to })
  })
  // pi's Stop: the stop gate's reason goes back as the next prompt.
  pi.on('agent_settled', async (_event: any, ctx: any) => {
    if (ctx.hasPendingMessages?.()) return
    const result = await fire(ctx, { hook_event_name: 'Stop' })
    if (result.out.decision === 'block' && result.out.reason) pi.sendUserMessage(result.out.reason)
  })
  pi.on('session_shutdown', async (event: any, ctx: any) => {
    await fire(ctx, { hook_event_name: 'SessionEnd', reason: event.reason })
  })

  const names = Object.values(GRAPH.models.pi.agents as Record<string, string>)
  pi.registerTool({
    name: AGENT_TOOL,
    label: 'story-loop agent',
    description: `Start one of story-loop's agents on a brief and wait for its report. Only during a story-loop run. Agents: ${names.join(', ')}.`,
    parameters: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: names, description: 'which story-loop agent' },
        description: { type: 'string', description: 'a 3-6 word title, shown on the board' },
        task: { type: 'string', description: 'the full brief' },
      },
      required: ['agent', 'description', 'task'],
      additionalProperties: false,
    } as any,
    async execute(toolCallId: string, params: any, signal: AbortSignal | undefined, _onUpdate: unknown, ctx: any) {
      const agent = piAgents()[params.agent]
      // Provider tool-call ids can run to hundreds of characters; the board needs a short one.
      const id = `${params.agent}-${createHash('sha1').update(toolCallId).digest('hex').slice(0, 8)}`
      const model = agent.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined)
      await fire(ctx, { hook_event_name: 'SubagentStart', agent_type: params.agent, agent_id: id })
      try {
        const run = await runAgent(agent, params.task, {
          cwd: ctx.cwd, model, signal,
          env: { STORY_LOOP_PI_PARENT: session(ctx), STORY_LOOP_PI_AGENT: params.agent, STORY_LOOP_PI_AGENT_ID: id },
        })
        if (run.code !== 0 && !run.text) throw new Error(`${params.agent} failed (exit ${run.code}): ${run.stderr.slice(-2000)}`)
        return { content: [{ type: 'text', text: run.text || '(the agent ended without a report)' }], details: { agent: params.agent, model, exitCode: run.code } }
      } finally {
        await fire(ctx, { hook_event_name: 'SubagentStop', agent_type: params.agent, agent_id: id })
      }
    },
  } as any)
}
