#!/usr/bin/env node
// One command hook for every event story-loop listens to. It does nothing unless
// a run is active in the checkout the event came from.
//   PreToolUse     guard pushes, merges and readiness; ownership; forward what the agent is doing
//   PostToolUse    hand notes typed on the board to the conductor
//   SubagentStart  / SubagentStop: forward workers appearing and leaving
//   Stop           hand over notes; keep the conductor going until a stage waits, blocks or all pass
//   SessionStart   / PostModelSwitch: remember the session's model; tell a new session about the run
//   PreModelSwitch warn when the conductor moves to a model story-loop was not tested with
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync, openSync, fstatSync, readSync, closeSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GRAPH, LEASE_MS, findRoot, load, update, emit as emitRaw, stopReason, liveWorkers, liveHelpers, deliver, current, ownerState, gitIn, boardUrl, boardLine, status, frictionEvent, runDir, REVIEW_SCHEMA } from './loop.mjs'
import { bind, record, redact, scrub, commandSummary } from './diag.mjs'

// The board feed is written whether or not diagnostics are on: everything it keeps is scrubbed first.
const emit = (root, event) => emitRaw(root, scrub(event))

const HERE = dirname(fileURLToPath(import.meta.url))
const MAX_STOP_BLOCKS = 3
const HEARTBEAT_MS = 60_000
// The plugin's agents and the model each one is defined with: the name carries the model,
// so the agent panel always shows what an agent spends. The advisor is the one agent on the
// advisor model: read-only judgment for the contract, triage, the retro.
export const PROFILES = {
  'worker-haiku': 'haiku', 'worker-sonnet': 'sonnet', 'worker-opus': 'opus', 'worker-opus-max': 'opus', 'advisor-fable': 'fable',
  'verifier-opus': 'opus', 'angle-opus': 'opus', 'angle-sonnet': 'sonnet',
}
// Commands with an effect outside this machine. With an unreadable state they are refused.
const OUTWARD = /\bgit\b[^\n;&|]*\spush\b|\bgh\b[^\n;&|]*\b(pr|api|issue|release)\b/
// Running a script that writes the run, not reading or grepping one (`grep x github.mjs` is no write).
const LOOP_WRITE = /\bnode\b[^\n;&|]*loop\.mjs["']?\s+(start|pass|skip|block|wait|back|put|task|checks|note|end|review|mutant|quality|finding|reopen|verification|angles|walkthrough|signoff|handled|diagnostics|park|story|steer|batch)\b|\bnode\b[^\n;&|]*\b(publish|github|mutate|quality)\.mjs/
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

// A shell command split into its simple commands (at ; && || | and newlines), quotes and
// heredoc bodies kept whole, so a commit message or a heredoc that says "git push" is text.
export function splitCommand(command) {
  const parts = []
  let cur = '', quote = null
  const body = command.replace(/\\\n/g, ' ').replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g, m => m.split('\n')[0])
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (quote) {
      cur += c
      if (c === quote) {
        if (quote === "'") quote = null
        else { let bs = 0; for (let k = i - 1; k >= 0 && body[k] === '\\'; k--) bs++; if (bs % 2 === 0) quote = null }
      }
      continue
    }
    if (c === '"' || c === "'") { quote = c; cur += c; continue }
    if (c === ';' || c === '\n' || c === '|' || c === '&') { if (cur.trim()) parts.push(cur.trim()); cur = ''; continue }
    cur += c
  }
  if (cur.trim()) parts.push(cur.trim())
  return parts
}

// What may start a simple command before the program itself: a subshell or group, env
// assignments, wrappers, a path to the binary.
const CMD = String.raw`^[({\s]*(?:(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)|env|sudo|command|exec|time|nohup)\s+)*(?:\S*\/)?`
const GIT_OPTS = String.raw`(?:\s+(?:-[cC]|--git-dir|--work-tree|--namespace|--exec-path|--config-env)(?:\s+|=)(?:[^\s"']|"[^"]*"|'[^']*')+|\s+-{1,2}[\w-]+(?:=\S+)?)*`
const GH_OPTS = String.raw`(?:\s+(?:-R|--repo)(?:\s+|=)\S+)*`
const PUSH = new RegExp(CMD + String.raw`git\b` + GIT_OPTS + String.raw`\s+(?:subtree\s+)?push\b`)
const NO_VERIFY = new RegExp(CMD + String.raw`git\b` + GIT_OPTS + String.raw`\s+(?:commit|push|merge)\b.*\s--no-verify\b`)
const GH_PR = verbs => new RegExp(CMD + String.raw`gh\b` + GH_OPTS + String.raw`\s+pr\b` + GH_OPTS + String.raw`\s+(?:${verbs})\b`)
const MERGE = GH_PR('merge|ready|update-branch')
const API = new RegExp(CMD + String.raw`gh\s+api\b.*(?:\/merges?\b|\/update-branch\b|mergePullRequest|markPullRequestReadyForReview|enablePullRequestAutoMerge|updatePullRequestBranch)`)
const API_WRITE = /\s(?:-X|--method)\s*(?:PUT|POST|PATCH|DELETE)\b|\s-[fF]\s|\s--(?:raw-)?field\b|\s--input\b|graphql/i

// Returns the reason one simple command is refused during a run, or null.
// ponytail: this reads the command's spelling, so it stops accidents and the
// plain spellings, not a determined `sh -c "$(...)"`. Pushes are refused
// outright and go through publish.mjs; the real boundary is branch protection on GitHub.
export function checkCommand(command) {
  for (const part of splitCommand(command)) {
    if (MERGE.test(part) || (API.test(part) && (API_WRITE.test(part) || !/\/merge\s*$/.test(part))))
      return 'story-loop never merges; a human does that on GitHub. The PR leaves draft only through github.mjs ready, after the push.'
    if (PUSH.test(part))
      return `story-loop: pushes go through the publisher, which pushes the checked commit to the story branch only: node "${join(HERE, 'publish.mjs')}"`
    if (GH_PR('review').test(part) && /\s(?:-a|--approve)\b/.test(part)) return 'story-loop never approves a PR; another developer does.'
    if (GH_PR('edit').test(part) && /\s(?:-B|--base)\b/.test(part)) return 'story-loop: the PR\'s base is the run\'s (loop.mjs put base, with the human); it is not changed on GitHub behind the run.'
    if (GH_PR('close|reopen').test(part)) return 'story-loop does not close or reopen the PR; that is the human\'s call.'
    if (GH_PR('create').test(part) && !/\s(?:-d|--draft)\b/.test(part)) return 'story-loop opens the PR as a draft (gh pr create --draft); it leaves draft only through github.mjs ready, after the push.'
    if (NO_VERIFY.test(part)) return 'story-loop: commits follow the repo\'s hooks; fix what they refuse instead of --no-verify.'
  }
  return null
}

// Two lifecycle steps in one Bash call (a commit and a publish, a pass and the next start).
// Auto mode runs a compound command without asking only when every part is allowed, and a
// denied chain leaves the run half-moved: which step landed is then a guess.
const COMMIT = new RegExp(CMD + String.raw`git\b` + GIT_OPTS + String.raw`\s+commit\b`)
export function stepsProblem(command) {
  const steps = splitCommand(command).filter(part => LOOP_WRITE.test(part) || COMMIT.test(part))
  return steps.length > 1
    ? `story-loop: one lifecycle step per Bash call (${steps.length} here). Run each of these as its own call, in order, and read its output before the next: ${steps.map(s => s.slice(0, 60)).join(' | ')}`
    : null
}

// A tool that writes to GitHub around the publisher and the GitHub helper.
export function checkTool(tool, ti = {}) {
  if (/^mcp__.*github.*__(merge_pull_request|push_files|create_or_update_file|delete_file|update_pull_request_branch)$/i.test(tool))
    return 'story-loop: pushes go through publish.mjs and merges are a human\'s; this GitHub tool writes around them.'
  if (/^mcp__.*github.*__create_pull_request_review$/i.test(tool) && /approve/i.test(String(ti.event ?? ''))) return 'story-loop never approves a PR; another developer does.'
  return null
}

// What a worker may not do: the conductor's moves. It runs tests and the loop's measuring
// tools when its brief says so; it never records a gate, commits, publishes or starts agents.
const WORKER_LOOP = /\bnode\b[^\n;&|]*\b(?:loop\.mjs["']?\s+(?:start|pass|skip|block|wait|back|put|task|checks|note|end|review|mutant|quality|finding|signoff|walkthrough|verification|angles|reopen|acquire|handled|followup|continue|park|story|init|batch)\b|publish\.mjs|github\.mjs)/
export function workerProblem(tool, ti = {}) {
  if (tool === 'Agent' || tool === 'Task') return 'story-loop: a worker does not start agents; report back and the conductor delegates.'
  if (tool !== 'Bash') return null
  const command = String(ti.command ?? '')
  // Read-only walkthrough validation (`loop.mjs walkthrough --check`) writes nothing; workers may self-check before returning.
  if (splitCommand(command).some(part => WORKER_LOOP.test(part) && !/\bloop\.mjs["']?\s+walkthrough\b[^\n;&|]*--check\b/.test(part)))
    return 'story-loop: recording the run, committing and publishing are the conductor\'s; report what you did and the conductor records it.'
  if (splitCommand(command).some(part => new RegExp(CMD + String.raw`git\b` + GIT_OPTS + String.raw`\s+commit\b`).test(part))) return 'story-loop: workers do not commit; the conductor commits accepted work.'
  return null
}

// Where each simple command of a shell command runs: a `cd` moves the ones after it, a
// `git -C` only its own. null where it cannot be read ($VAR, `cd -`, globs).
export function partDirs(command, cwd) {
  let here = cwd
  const outer = [] // a `( … )` subshell's cd ends with it
  return splitCommand(command).map(part => {
    if (part.startsWith('(')) outer.push(here)
    const leave = () => { if (/\)\s*$/.test(part) && outer.length) here = outer.pop() }
    const cd = part.match(/^[({\s]*cd\s+("[^"]*"|'[^']*'|[^\s;&|)]+)/)
    const gitC = part.match(/\bgit\s+-C\s+("[^"]*"|'[^']*'|\S+)/)
    const target = raw => {
      const r = raw.replace(/^(["'])(.*)\1$/, '$2')
      return /[$`*?]/.test(r) || r === '-' ? null : resolve(here ?? cwd, r.replace(/^~(?=\/|$)/, homedir()))
    }
    if (cd) { here = here === null ? null : target(cd[1]); const at = here; leave(); return [part, at] }
    const at = gitC ? (here === null ? null : target(gitC[1])) : here
    leave()
    return [part, at]
  })
}

// The run that guards a directory: its checkout's, or, from a Claude Code worktree nested in
// it (.claude/worktrees/<name>, where isolated workers run), the checkout around it.
export function guardRoot(dir) {
  const root = findRoot(dir)
  if (root) return root
  const nested = dir.match(/^(.*?)\/\.claude\/worktrees\/[^/]+/)
  return nested ? findRoot(nested[1]) : null
}

// The board is where the human answers. An agent that reaches it (a curl, a page in the
// verifier's browser) could answer in the human's name, so no agent talks to it: the
// conductor gives the human its address, and the human opens it.
export function boardProblem(tool, ti = {}, url = null, worker = false) {
  const port = url && new URL(url).port
  const names = port ? new RegExp(`(?<![\\w.-])(localhost|127\\.0\\.0\\.1|\\[::1\\]|0\\.0\\.0\\.0):${port}\\b`) : null
  const said = tool === 'Bash' ? String(ti.command ?? '') : JSON.stringify(ti)
  if (names?.test(said) && (tool === 'Bash' || worker))
    return 'story-loop: the board is the human\'s; agents do not call it or open it. Give the human its address (loop.mjs status prints it) and let them answer there.'
  return null
}

// The run's own state: only loop.mjs and the scripts write it. A Write to active.json, a
// sed on it, or deleting .start-story (git clean -x, git stash --all, rm -r) would pass
// any gate or switch every guard off, so none of them runs during a run.
const STATE_FILE = /\.start-story\/(?:active[^/\s'"]*\.json|board\.json|ports\.json|events\.jsonl|\.lock|[^/\s'"]+\/inbox\.json[^/\s'"]*)/
const STATE_DIR = /(?:^|[\s'"=])(?:\.\/)?\.start-story(?:\/(?:[^/\s'"]+\/?)?)?\*?(?=$|[\s'";&|)])/
const SHELL_WRITE = /(?:^|[^<>&\d])>>?(?!&)|\b(?:sed|perl)\s+(?:-\w+\s+)*-\w*i|\btee\b|\btruncate\b|\b(?:mv|cp|rm|ln|install|dd)\b/
export function stateProblem(tool, ti = {}) {
  const why = 'story-loop: the run\'s state is written by loop.mjs only, and it is not deleted mid-run. ' +
    'Use the loop.mjs command for what you meant (put, finding, recover, end); to drop the run: loop.mjs end.'
  if (EDIT_TOOLS.has(tool)) return STATE_FILE.test(String(ti.file_path ?? ti.notebook_path ?? '')) ? why : null
  if (tool !== 'Bash') return null
  const command = String(ti.command ?? '')
  for (const part of command.split(/&&|\|\||;|\n|\|/)) {
    if (/\bgit\b[^\n]*\sclean\b[^\n]*\s-\w*[xX]/.test(part) || /\bgit\b[^\n]*\sstash\b[^\n]*\s(?:--all|--include-untracked\s+--all|-\w*a\w*)\b/.test(part)) return why
    if (/\b(?:rm|mv|rmdir|trash)\b/.test(part) && STATE_DIR.test(part)) return why
    if (STATE_FILE.test(part) && SHELL_WRITE.test(part)) return why
  }
  // A redirect into a state file can follow a pipe: `jq … active.json | sponge active.json`, `… > .start-story/active.json`.
  if (/(?:>>?|\bsponge\b|\btee\b)\s*['"]?[^\s'"]*\.start-story\/(?:active|[^/\s'"]+\/inbox)/.test(command)) return why
  return null
}

// A read-only agent cannot write its answer: a review, or an advisor's map, is kept here, so the conductor does not retype it.
function keepAnswer(root, run, { agent_type, agent_id, tool_input }) {
  const message = tool_input?.message
  const role = /^(story-loop[:\-])?(advisor|angle)-/.exec(agent_type ?? '')?.[2]
  if (!role || !/^[\w-]+$/.test(agent_id ?? '') || typeof message !== 'string') return
  try {
    const answer = JSON.parse(message)
    const map = role === 'advisor' && Array.isArray(answer?.nodes) && Array.isArray(answer?.edges)
    if (answer?.schema !== REVIEW_SCHEMA && !map) return
    const dir = join(runDir(root, run), 'answers')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${agent_id}.json`), message)
  } catch { /* not JSON, or not writable: the conductor writes the answer out itself */ }
}

function claimTitle(root, agentType) {
  // ponytail: titles are matched to workers by type in spawn order; two workers
  // of one tier starting together can swap titles. Fix with the spawn's
  // tool_use_id if SubagentStart ever carries it.
  const file = join(root, '.start-story', 'spawns.jsonl')
  if (!existsSync(file)) return undefined
  const rows = readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  const i = rows.findIndex(r => r.agent === agentType)
  if (i < 0) return undefined
  const [row] = rows.splice(i, 1)
  writeFileSync(file, rows.map(r => JSON.stringify(r) + '\n').join(''))
  return row.title
}

// ---- models: who may think with what -------------------------------------------
// graph.json names the conductor's model and the models work may be delegated to.

const MODELS = GRAPH.models
const cap = s => s.charAt(0).toUpperCase() + s.slice(1)
// A session on an OpenAI model is Codex CLI, which has its own conductor rule.
const onCodex = model => /^gpt-/i.test(model)
const isConductorModel = model => new RegExp(onCodex(model) ? MODELS.codex.conductor : MODELS.conductor, 'i').test(model)
const conductorName = model => onCodex(model) ? MODELS.codex.label : MODELS.conductor
const modelFile = sessionId => join(tmpdir(), `story-loop-model-${String(sessionId).replace(/[^\w-]/g, '')}`)
const knownModel = sessionId => { try { return readFileSync(modelFile(sessionId), 'utf8').trim() } catch { return null } }
// Any model may conduct; one story-loop was not tested with gets a warning the human sees, not a refusal.
const untested = model => `story-loop: the conductor was tested with ${conductorName(model)}; this session is on ${model}. ` +
  'The run goes on, but the guards cannot make a weaker model judge well: read the contract, the triage and the report closely.'
const warn = message => console.log(JSON.stringify({ systemMessage: message }))
// What the session carried before any work: the first answer's context (system prompt, tools,
// connector instructions, memory). The conductor pays it again on every one of its ~400 turns.
// ponytail: a fixed line; 60k leaves room for the harness and the skill, not for a dozen chat connectors.
const HEAVY_START = 60000
const TAIL_BYTES = 64 * 1024
function readTail(path) {
  let fd
  try {
    fd = openSync(path, 'r')
    const size = fstatSync(fd).size
    const len = Math.min(size, TAIL_BYTES)
    const buf = Buffer.allocUnsafe(len)
    readSync(fd, buf, 0, len, size - len)
    return { text: buf.toString('utf8'), partial: size > len }
  } catch { return null } finally { if (fd !== undefined) try { closeSync(fd) } catch {} }
}
export function startTokens(transcriptPath, last = false) {
  const scan = lines => {
    for (const line of lines) {
      let e; try { e = JSON.parse(line) } catch { continue }
      const u = e?.type === 'assistant' && e.message?.usage
      if (u) return (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0)
    }
    return null
  }
  if (last) {
    const tail = readTail(transcriptPath)
    if (!tail) return null
    const found = scan(tail.text.split('\n').reverse())
    if (found !== null || !tail.partial) return found
  }
  let lines = []
  try { lines = readFileSync(transcriptPath, 'utf8').split('\n') } catch { return null }
  if (last) lines.reverse()
  return scan(lines)
}
const heavyStart = tokens => `story-loop: this session starts at ${Math.round(tokens / 1000)}k tokens before any work, and the conductor pays that again on every turn. ` +
  'For the next run, start the session with the chat connectors it does not use turned off (Slack, Gmail, Drive, Calendar, meeting notes…).'
// ponytail: a fixed line, said to the human at a stage boundary (only they can compact). Measure per model's window if it misfires.
const HEAVY_NOW = 200000
const heavyNow = tokens => `story-loop: the conductor's context is at ${Math.round(tokens / 1000)}k tokens, and every turn from here pays that again. ` +
  'A stage just ended, so this is a safe point to run /compact: the run\'s state is on disk and the loop reloads its rules after a compaction. ' +
  'To have it happen by itself, see "Compaction window" in the setup check (doctor.mjs).'

// Returns why a delegation is refused during a run, or null. The plugin's own
// workers carry their model in their definition; anything else must name one.
export function checkAgent({ subagent_type: type = 'general-purpose', model } = {}, session = '', harness = '') {
  // pi's and Cursor's agents are named by role, not model: the human picks the models
  // (pi/story-loop.ts, cursor/agents). Cursor's carry a prefix, so a user's own `verifier` is not taken for ours.
  if (harness === 'pi' || harness === 'cursor') {
    const p = harness === 'cursor' ? 'story-loop-' : ''
    const names = Object.values(MODELS.pi.agents).map(name => p + name)
    return names.includes(type) ? null
      : `story-loop: delegate to story-loop's ${harness === 'pi' ? 'pi' : 'Cursor'} agents (${names.join(', ')}), not "${type}": the verifier is ${p}verifier, a review angle ${p}angle, a search ${p}worker-small, Opus-level work ${p}worker-large.`
  }
  // Codex spawns name no model: the agent's name decides, and its file pins the model.
  if (onCodex(session)) {
    const names = Object.values(MODELS.codex.agents).map(a => a.name)
    return names.includes(type) ? null
      : `story-loop: delegate to the Codex story-loop agents (${names.join(', ')}), not "${type}": the verifier is verifier-sol, a review angle angle-sol, a search worker-luna. ` +
        `If Codex does not know them, install them: node "${join(HERE, 'codex-agents.mjs')}"`
  }
  const allowed = MODELS.delegates
  const name = type.replace(/^story-loop:/, '')
  const profile = Object.hasOwn(PROFILES, name) ? PROFILES[name] : undefined
  if (model && !allowed.includes(model) && model !== profile)
    return `story-loop: work is delegated to ${allowed.join(', ')} only, not "${model}". ${cap(MODELS.advisor)} judgment goes through story-loop:advisor-${MODELS.advisor}.`
  if (profile) return model && model !== profile
    ? `story-loop: ${type} is defined on ${profile}; drop model: ${model}, or pick the worker defined on ${model}.`
    : null
  if (new RegExp(MODELS.advisor, 'i').test(type)) return `story-loop: "${type}" is not story-loop's ${MODELS.advisor} agent; use story-loop:advisor-${MODELS.advisor} for judgment, a story-loop worker for work.`
  // Any other type shows its own name, not its model, in the agent panel.
  return `story-loop: delegate to the story-loop agents, whose names carry their model (${Object.keys(PROFILES).map(p => `story-loop:${p}`).join(', ')}), not "${type}": the verifier is verifier-opus, a review angle angle-opus, a search worker-haiku.`
}

// Front-end work is briefed with modern-web-guidance in hand: the conductor runs the
// skill before the first worker brief in build that names an HTML, CSS or client-side JS file.
// .mjs and .cjs do not count (Node code here), so a browser module named .mjs is not caught.
// ponytail: file extensions in the brief decide what is front-end work; a brief naming no file is not caught.
const FRONTEND = /\.(html?|haml|erb|slim|css|scss|sass|js|[cm]?jsx|tsx?|vue|svelte)\b/i
export function guidanceProblem(ti = {}, run = {}) {
  if (run.web_guidance || !run.stages || current(run) !== 'build') return null
  if (!/^(story-loop[:\-])?worker-/.test(ti.subagent_type ?? '') || !FRONTEND.test(String(ti.prompt ?? ''))) return null
  return 'story-loop: this brief names front-end files and modern-web-guidance has not run for this story. ' +
    'Run the modern-web-guidance skill now and put the patterns it returns into the brief as concrete specs; ' +
    'only where the human says it cannot be used: loop.mjs put web_guidance "human: <why>".'
}

// A refusal never reaches the tool, so no later hook sees it: it is recorded here,
// before the exit. record() cannot throw, so a recording failure never weakens a denial.
let DENIED = null // { root, tool, tool_use_id } once the checkout of the event is known; { stage, program } too once the run is known to be this session's
const deny = message => {
  if (DENIED) record(DENIED.root, 'guard.denied', { reason: message, tool: DENIED.tool, tool_use_id: DENIED.tool_use_id })
  // The retro counts denials whether or not diagnostics are on.
  if (DENIED?.stage) try { emit(DENIED.root, frictionEvent('guard', DENIED.stage, DENIED.program, message)) } catch { /* the denial stands either way */ }
  console.error(message)
  process.exit(2)
}

// What a tool call was, small enough to keep: no file contents, no full output.
function toolSummary(root, input) {
  const ti = input.tool_input ?? {}
  const tr = input.tool_response
  const response = tr == null ? undefined : typeof tr === 'string' ? redact(tr).slice(0, 500)
    : { status: tr.status, agent_id: tr.agentId, resolved_model: tr.resolvedModel, total_tokens: tr.totalTokens, total_duration_ms: tr.totalDurationMs, exit_code: tr.exitCode ?? tr.exit_code, interrupted: tr.interrupted }
  return {
    tool: input.tool_name ?? null, tool_use_id: input.tool_use_id ?? null,
    file: ti.file_path ? relative(root, resolve(root, ti.file_path)) : undefined,
    ...(typeof ti.command === 'string' ? (({ program, text }) => ({ program, command: text }))(commandSummary(ti.command, 300)) : {}),
    subagent: ti.subagent_type, model: ti.model, description: ti.description, response,
  }
}
// Codex CLI sends the same events under its own tool names and shapes; they are read as
// Claude Code's, so every rule below speaks one vocabulary. The patch text is dropped
// here: it holds file contents, which the board and diagnostics never keep.
// ponytail: a patch touching several files shows its first one only.
export function normalize(input) {
  const tool = input.tool_name ?? ''
  const ti = input.tool_input ?? {}
  if (tool === 'apply_patch') {
    const file = String(ti.command ?? '').match(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/m)?.[1]
    return { ...input, tool_name: 'Edit', tool_input: file ? { file_path: file } : {} }
  }
  // Codex's brief (`message`) arrives encrypted: guidanceProblem cannot read it, so it is not passed on.
  if (/spawn_agent$/.test(tool)) return { ...input, tool_name: 'Agent', tool_input: { subagent_type: ti.agent_type, description: ti.task_name } }
  return input
}

// One diagnostic record per hook event. Pre and post of a tool call share its
// tool_use_id; a start with no end is a call that was cancelled or cut off.
function diagnose(root, input, model) {
  const event = input.hook_event_name
  const elapsed_ms = Number.isFinite(input.duration_ms) ? input.duration_ms : null
  switch (event) {
    case 'PreToolUse': return record(root, 'tool.start', toolSummary(root, input))
    case 'PostToolUse': return record(root, 'tool.end', { ...toolSummary(root, input), outcome: 'ok', elapsed_ms })
    case 'PostToolUseFailure': return record(root, 'tool.failed', { ...toolSummary(root, input), outcome: input.is_interrupt ? 'interrupted' : 'error', reason: redact(String(input.error ?? '')).slice(0, 1000), elapsed_ms })
    case 'SubagentStart': case 'SubagentStop': return record(root, event === 'SubagentStart' ? 'agent.start' : 'agent.stop', { agent_type: input.agent_type ?? null, agent_id: input.agent_id ?? null })
    case 'SessionStart': return record(root, 'session.start', { source: input.source ?? null, model: input.model ?? model })
    case 'SessionEnd': return record(root, 'session.end', { reason: input.reason ?? null })
    case 'PreModelSwitch': case 'PostModelSwitch': return record(root, 'model.switch', { phase: event, to: input.to_model ?? input.requested_model ?? null, from: model })
  }
}

// Adds (since = a time) or removes (since = null) one worker of the run's live set.
function liveWorker(root, id, since) {
  try {
    update(root, r => {
      const live = { ...r.live_workers }
      if (since == null) { if (!(id in live)) return undefined; delete live[id] } else live[id] = since
      return { ...r, live_workers: live }
    })
  } catch { /* the board still shows the worker; the stop gate only errs toward keeping the conductor going */ }
}

// `loop.mjs acquire [--takeover "<reason>"]`: only the hook knows the session id.
function acquire(root, session, command) {
  const takeover = command.match(/--takeover\s+(["'])(.+?)\1/)?.[2]
  let refused = null
  update(root, run => {
    const state = ownerState(run, session)
    if (state === 'ours') return undefined
    if (state === 'live' && !takeover) {
      refused = `story-loop: run ${run.story} is owned by session ${run.owner.session}, active within the last ${LEASE_MS / 60_000} minutes. ` +
        'If that session is gone or the human wants this one to take over: loop.mjs acquire --takeover "<why>"'
      return undefined
    }
    emit(root, { kind: 'session', phase: 'acquired', text: `session ${session} took over from ${run.owner?.session ?? 'nobody'} (${state}${takeover ? `: ${takeover}` : ''})` })
    // The session that lost the run is retired: its workers may still be running, and their edits are refused from here on.
    const retired = [...new Set([...(run.retired ?? []), run.owner?.session])].filter(s => s && s !== session)
    // Each change of owner is a new generation: notes handed to the old owner are handed over
    // again, and a helper the old owner started is known to have outlived it.
    const generation = (run.owner?.generation ?? 0) + 1
    record(root, 'ownership', { outcome: 'acquired', from: run.owner?.session ?? null, to: session, lease: state, reason: takeover ?? null, generation, outstanding: Object.keys(run.ops ?? {}) })
    return { ...run, retired, owner: { session, since: new Date().toISOString(), heartbeat: Date.now(), generation }, stop_blocks: 0 }
  })
  if (refused) deny(refused)
}

function main() {
  // The board's explainer is a separate read-only `claude -p`; it is never the conductor.
  if (process.env.STORY_LOOP_EXPLAINER) return
  const input = normalize(JSON.parse(readFileSync(0, 'utf8') || '{}'))
  const event = input.hook_event_name
  const command = String(input.tool_input?.command ?? '')

  // Remember the session's model whenever Claude Code tells us; no other event carries it.
  if (event === 'SessionStart' && input.model) writeFileSync(modelFile(input.session_id), String(input.model))
  if (event === 'PostModelSwitch' && input.to_model) writeFileSync(modelFile(input.session_id), String(input.to_model))
  // A run started on a model story-loop was not tested with is warned about. An unknown model passes: we cannot see it.
  // A shell command is guarded by the run of the checkout it acts in, not the session's: a push
  // that cds into another repository is not this run's. Any doubt keeps the session's checkout.
  const cwd = input.cwd || process.cwd()
  const parts = event === 'PreToolUse' && input.tool_name === 'Bash' ? partDirs(command, cwd) : []
  // The run guarding a refused command is the one of the checkout it acts in; any doubt keeps the session's.
  const refusedIn = parts.filter(([part]) => checkCommand(part)).map(([, dir]) => guardRoot(dir ?? cwd))
  const root = refusedIn.find(Boolean) ?? guardRoot(cwd)
  if (root) DENIED = { root, tool: input.tool_name ?? null, tool_use_id: input.tool_use_id ?? null }
  if (event === 'PreToolUse' && input.tool_name === 'Bash' && !input.agent_id && (/loop\.mjs["']?\s+(init|followup|continue|start|back)\b/.test(command) || /loop\.mjs["']?\s+pass\b[^\n;&|]*--start\b/.test(command))) {
    const model = knownModel(input.session_id)
    const tokens = /loop\.mjs["']?\s+(init|followup|continue)\b/.test(command) && input.transcript_path ? startTokens(input.transcript_path) : null
    const now = (/loop\.mjs["']?\s+(start|back)\b/.test(command) || /loop\.mjs["']?\s+pass\b[^\n;&|]*--start\b/.test(command)) && input.transcript_path ? startTokens(input.transcript_path, true) : null
    const notes = [model && !isConductorModel(model) ? untested(model) : null, tokens > HEAVY_START ? heavyStart(tokens) : null, now > HEAVY_NOW ? heavyNow(now) : null].filter(Boolean)
    if (notes.length) warn(notes.join('\n'))
  }

  if (!root) return
  let run
  try { run = load(root) } catch (error) {
    // Unreadable state never turns a refusal into an allow: outward commands wait for recovery.
    if (event === 'PreToolUse' && input.tool_name === 'Bash' && OUTWARD.test(command) && !/loop\.mjs["']?\s+recover\b/.test(command))
      deny(`story-loop: ${error.message}. Pushes, merges and PR changes wait until it is recovered.`)
    // A run that cannot be read is not a run that ended: the session does not stop silently on it.
    // Once only (stop_hook_active): a state that stays broken must not hold the session forever.
    if (event === 'Stop' && !input.stop_hook_active)
      console.log(JSON.stringify({ decision: 'block', reason: `story-loop: the run state cannot be read (${error.message}). Run loop.mjs recover, then go on with loop.mjs status; if it cannot be recovered, tell the human.` }))
    return
  }
  // A finished run guards nothing: it is archived at the retro, and until then it must not hold up other work.
  if (!current(run)) return
  const state = ownerState(run, input.session_id)
  const ours = state === 'ours'
  // Another session in this checkout working on another branch is not part of the run: no guards for it.
  // Asked only when it can matter: the owning session is never a bystander, and git is a process per tool call.
  let branch = null
  if (!ours && run.branch) try { branch = gitIn(root)('rev-parse', '--abbrev-ref', 'HEAD') } catch {}
  const bystander = Boolean(branch) && branch !== run.branch
  // Recording is the run's own switch (loop.mjs diagnostics on); with it off this binds to nothing.
  bind(root, run, { session: input.session_id ?? null, agent: input.agent_id ? `${input.agent_type ?? 'agent'}:${input.agent_id}` : 'conductor', stage: current(run) })
  diagnose(root, input, knownModel(input.session_id))
  // Friction the retro reads, diagnostics on or off: this session's (and its workers') failed calls and denials.
  if (ours && !bystander) {
    const program = input.tool_name === 'Bash' ? commandSummary(command).program ?? 'Bash' : input.tool_name ?? null
    DENIED = { ...DENIED, stage: current(run), program }
    if (event === 'PostToolUseFailure' && !input.is_interrupt) try { emit(root, frictionEvent('tool', current(run), program, redact(String(input.error ?? '')))) } catch { /* a lost count never stops the session */ }
  }

  // Switching the conductor mid-run to an untested model is the human's call; they are told what it means.
  if (event === 'PreModelSwitch') {
    const to = String(input.to_model ?? input.requested_model ?? '')
    if ((ours || state === 'unowned') && current(run) && to && !isConductorModel(to)) warn(untested(to))
    return
  }
  if (event === 'SessionStart') {
    // A compaction summarises the conversation, the skill's rules and the run's ids with it:
    // the conductor gets the run back from the state, which is what it trusts anyway.
    if (ours && input.source === 'compact' && current(run)) return console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext:
      `story-loop: your context was compacted in the middle of run ${run.story}. Before anything else: if the story-loop skill's text is no longer above, load it again with the Skill tool (story-loop:story-loop), ` +
      'read the stage file of the current stage again, run `loop.mjs inbox`, and go on from the state below, not from the summary. ' +
      `Request ids, attempts and evidence are in the state; never re-derive them from memory.\n\n${status(run, root)}` } }))
    if (ours || !current(run)) return
    const who = state === 'unowned' ? 'no session owns it yet' : `session ${run.owner.session} owns it (${state === 'live' ? 'still active' : 'lease expired'})`
    return console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext:
      `A story-loop run is active in this checkout: ${run.story}, stage ${current(run)}; ${who}. ` +
      'To continue it here, load /story-loop and run `loop.mjs acquire` first; its notes, stop gate and delegation rules then follow this session.' } }))
  }
  const agent = input.agent_type || 'conductor'
  const agent_id = input.agent_id || 'conductor'
  // Any hook call of the owning session renews its lease, a worker's included:
  // a conductor waiting on its workers is active, not gone.
  // ponytail: one tool call running longer than the lease with no other activity still lets it expire.
  if (ours && input.session_id && Date.now() - (run.owner.heartbeat ?? 0) > HEARTBEAT_MS) {
    try {
      // The transcripts of the sessions that drove the run are where the ledger reads its token counts.
      const transcripts = r => input.transcript_path ? [...new Set([...(r.transcripts ?? []), input.transcript_path])] : r.transcripts
      update(root, r => ownerState(r, input.session_id) === 'ours' ? { ...r, owner: { ...r.owner, heartbeat: Date.now() }, transcripts: transcripts(r) } : undefined)
    } catch { /* a missed heartbeat is retried on the next call */ }
  }

  switch (event) {
    case 'PreToolUse': {
      const tool = input.tool_name
      const ti = input.tool_input ?? {}
      if (bystander) return
      const onBoard = boardProblem(tool, ti, boardUrl(root), Boolean(input.agent_id)) ?? stateProblem(tool, ti)
      if (onBoard) deny(onBoard)
      const outward = checkTool(tool, ti) ?? (input.agent_id ? workerProblem(tool, ti) : null)
      if (outward) deny(outward)
      if (tool === 'Bash') {
        // A push in another repository is not the run's; a merge or approval acts on GitHub, wherever it is typed.
        const [, refused] = parts.map(([part, dir]) => [!PUSH.test(part) || dir === null || guardRoot(dir) === root, checkCommand(part)]).find(([here, why]) => here && why) ?? []
        if (refused) deny(refused)
        const chained = stepsProblem(command)
        if (chained) deny(chained)
        if (!input.agent_id && /loop\.mjs["']?\s+acquire\b/.test(command)) return acquire(root, input.session_id, command)
        if (LOOP_WRITE.test(command) && (state === 'live' || state === 'expired'))
          deny(`story-loop: run ${run.story} belongs to session ${run.owner.session}. Run loop.mjs acquire first.`)
      }
      // ponytail: this sees the edit tools only; a file changed through a shell command is not caught.
      if (EDIT_TOOLS.has(tool) && !ours && run.retired?.includes(input.session_id))
        deny(`story-loop: session ${run.owner?.session} took over run ${run.story}; this session and its workers no longer change its code. Stop here and report what you had done.`)
      // Every refusal is decided before any write, so a busy lock can never turn one into an allow.
      if (tool === 'Agent' || tool === 'Task') {
        const refused = (ours || state === 'unowned') && (checkAgent(ti, input.model || knownModel(input.session_id), input.harness) ?? guidanceProblem(ti, run))
        if (refused) deny(refused)
      }
      const readGuidance = tool === 'Read' && /(^|\/)modern-web-guidance\/SKILL\.md$/i.test(String(ti.file_path ?? ti.path ?? ''))
      if (((tool === 'Skill' && /(^|:)modern-web-guidance$/.test(String(ti.skill ?? ''))) || readGuidance) && ours && !run.web_guidance) {
        try { update(root, r => r.web_guidance ? undefined : { ...r, web_guidance: 'used' }) } catch { /* recorded on its next run */ }
      }
      // The first session to drive loop.mjs owns an unowned run.
      if (!input.agent_id && input.session_id && state === 'unowned' && tool === 'Bash' && /loop\.mjs/.test(command)) {
        try {
          update(root, r => ownerState(r, input.session_id) === 'unowned'
            ? { ...r, owner: { session: input.session_id, since: new Date().toISOString(), heartbeat: Date.now() } } : undefined)
        } catch { /* claimed on the next call */ }
      }
      // Only the run's own session shows on its board; another session in this checkout is not the conductor.
      if (!ours) return
      if (tool === 'Agent' || tool === 'Task') {
        appendFileSync(join(root, '.start-story', 'spawns.jsonl'),
          JSON.stringify({ agent: ti.subagent_type ?? 'general-purpose', title: ti.description }) + '\n')
        return
      }
      if (tool === 'SubagentHandback') keepAnswer(root, run, input)
      const file = ti.file_path ? relative(root, resolve(root, ti.file_path)) : undefined
      emit(root, { kind: 'tool', agent, agent_id, tool, file, ...(tool === 'Bash' ? commandSummary(command) : {}) })
      return
    }
    case 'SubagentStart':
      // The stop gate lets a conductor end its turn while its workers run: their
      // reports arrive as notifications, and only an idle conductor receives them.
      if (ours && input.agent_id) liveWorker(root, input.agent_id, Date.now())
      return emit(root, { kind: 'agent', phase: 'start', agent, agent_id, text: claimTitle(root, input.agent_type) })
    case 'SubagentStop':
      if (input.agent_id) liveWorker(root, input.agent_id, null)
      return emit(root, { kind: 'agent', phase: 'stop', agent, agent_id })
    case 'PostToolUse': {
      // Notes typed on the board reach the conductor between two of its tool
      // calls. Never a worker: it would act on them without the plan.
      if (input.agent_id) return
      // A worker whose result came back has ended, whether or not its SubagentStop arrived.
      const done = input.tool_response
      if ((input.tool_name === 'Agent' || input.tool_name === 'Task') && done?.agentId && done.status === 'completed') liveWorker(root, done.agentId, null)
      // `loop.mjs init` (or `continue`) created the run after its PreToolUse ran: the session that ran it owns it.
      if (state === 'unowned' && input.tool_name === 'Bash' && /loop\.mjs["']?\s+(init|followup|continue)\b/.test(command) && input.session_id) {
        update(root, r => ownerState(r, input.session_id) === 'unowned'
          ? { ...r, owner: { session: input.session_id, since: new Date().toISOString(), heartbeat: Date.now() } } : undefined)
        return
      }
      if (!ours) return
      // Notes that cannot be read are said out loud, never treated as no notes.
      let notes
      try { notes = deliver(root, 'while working', input.session_id) } catch (error) { notes = `story-loop: ${error.message}. Tell the human: notes they typed on the board may be waiting in that file.` }
      if (notes) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: notes } }))
      return
    }
    case 'Stop': {
      if (!ours) return
      let notes
      try { notes = deliver(root, 'before stopping', input.session_id) } catch (error) {
        if (input.stop_hook_active) return console.log(JSON.stringify({ systemMessage: `story-loop: board notes could not be read (${error.message}); some may be waiting in the run's inbox.json.` }))
        notes = `story-loop: ${error.message}. Notes the human typed on the board may be waiting in that file: run loop.mjs inbox, and tell the human if it cannot be read.`
      }
      if (notes) { record(root, 'stop', { outcome: 'blocked', reason: 'notes from the board were waiting' }); return console.log(JSON.stringify({ decision: 'block', reason: notes })) }
      const reason = stopReason(run)
      if (!reason) {
        const waiting = [...liveWorkers(run).map(() => 'worker'), ...liveHelpers(run).map(o => o.kind)]
        record(root, 'stop', { outcome: 'allowed', reason: waiting.length ? `waiting on ${waiting.join(', ')}` : undefined })
        emit(root, { kind: 'session', phase: 'idle' })
        // Shown to the human by the app itself: where to look does not depend on what the agent wrote.
        const asks = GRAPH.stages.filter(s => run.stages[s.id]?.status === 'waiting' && run.stages[s.id].waiting_on === 'human')
        const line = boardLine(boardUrl(root), asks.length > 0)
        if (line) console.log(JSON.stringify({ systemMessage: `story-loop ${run.story}${asks.length ? ` · ${asks.map(s => s.label).join(', ')} waits for you` : ''}. ${line}` }))
        return
      }
      if ((run.stop_blocks ?? 0) >= MAX_STOP_BLOCKS) {
        // Give way, but say so in the run: the stage is blocked, not quietly pending.
        const cur = current(run)
        const why = `stop gate: the conductor stopped ${MAX_STOP_BLOCKS + 1} times without moving "${cur}"; resume with loop.mjs start ${cur}`
        update(root, r => ({ ...r, stop_blocks: 0, stages: { ...r.stages, [cur]: { ...r.stages[cur], status: 'blocked', reason: why } } }))
        record(root, 'transition', { verb: 'block', stage: cur, attempt: run.stages[cur].attempt ?? 1, outcome: 'accepted', reason: why, by: 'stop gate' })
        return emit(root, { kind: 'stage', stage: cur, verb: 'block', text: why })
      }
      update(root, r => ({ ...r, stop_blocks: (r.stop_blocks ?? 0) + 1 }))
      record(root, 'stop', { outcome: 'blocked', reason })
      console.log(JSON.stringify({ decision: 'block', reason }))
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // A broken hook must not take the session down; only a deliberate deny exits 2.
  // Policy failures are handled above (unreadable state refuses outward commands).
  try { main() } catch (error) { console.error(`story-loop hook: ${error.message}`); process.exit(0) }
}
