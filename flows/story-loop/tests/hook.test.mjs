import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkCommand, stepsProblem, checkAgent, checkTool, workerProblem, guidanceProblem, partDirs, boardProblem, stateProblem } from '../skills/story-loop/scripts/hook.mjs'
import { newRun, save, load, move, readInbox, writeInbox, LEASE_MS, REVIEW_SCHEMA } from '../skills/story-loop/scripts/loop.mjs'
import { B, sideBySide } from './helpers.mjs'

const HOOK = fileURLToPath(new URL('../skills/story-loop/scripts/hook.mjs', import.meta.url))
const fire = (cwd, input, env = {}) => spawnSync('node', [HOOK], { input: JSON.stringify({ cwd, session_id: 's1', ...input }), encoding: 'utf8', env: { ...process.env, ...env } })
const bash = command => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } })
function runDirWith(patch = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sl-run-'))
  mkdirSync(join(root, '.start-story'))
  save(root, { ...newRun('sc-1'), branch: B, ...patch })
  return root
}
const owned = (session = 's1', heartbeat = Date.now()) => ({ owner: { session, since: 'x', heartbeat } })

test('raw pushes are refused during a run; publish.mjs is the way', () => {
  for (const cmd of ['git push', 'git push origin', `git push -u origin ${B}`, `git push -uf origin ${B}`, 'git push --follow-tags',
    `git -C ../other push`, `git -c push.default=matching push`, 'git --git-dir .git push', 'git --work-tree . push origin', `cd x; git push origin main`, `git add a && git push origin ${B}`])
    assert.match(checkCommand(cmd), /publish\.mjs/, cmd)
  for (const cmd of ['git status && git log --oneline', 'git stash push -m wip', 'git commit -m "fix the push guard"', 'node publish.mjs', 'git merge origin/main'])
    assert.equal(checkCommand(cmd), null, cmd)
})

test('merging and marking ready are refused in every plain spelling', () => {
  for (const cmd of ['gh pr merge 12 --squash', 'gh --repo a/b pr merge 1', 'gh -R a/b pr merge 1 --auto', 'gh pr ready 12',
    'gh api -X PUT repos/o/r/pulls/12/merge', 'gh api graphql -f query="mutation{markPullRequestReadyForReview(input:{})}"',
    'gh api graphql -f query="mutation{mergePullRequest(input:{})}"'])
    assert.match(checkCommand(cmd), /never merges/, cmd)
  assert.equal(checkCommand('gh pr view 12'), null)
  assert.equal(checkCommand('gh pr edit 12 --add-reviewer @copilot'), null)
})

// The stage files are what the conductor copies from: a command line in them that the guard
// refuses costs a denial and a retry on every run.
test('no command line in SKILL.md or a stage file is one the hook refuses', () => {
  const skill = fileURLToPath(new URL('../skills/story-loop/', import.meta.url))
  const files = ['SKILL.md', ...readdirSync(join(skill, 'stages')).filter(f => f.endsWith('.md')).map(f => join('stages', f))]
  const ALIAS = { LOOP: 'loop', GH: 'github', PUBLISH: 'publish', QUALITY: 'quality', MUTATE: 'mutate' }
  let lines = 0
  for (const file of files) {
    for (const [, block] of readFileSync(join(skill, file), 'utf8').matchAll(/```bash\n([\s\S]*?)```/g)) {
      for (const line of block.split('\n')) {
        const cmd = line.replace(/\b(LOOP|GH|PUBLISH|QUALITY|MUTATE)\b/g, (_, a) => `node /x/scripts/${ALIAS[a]}.mjs`)
        lines++
        assert.equal(stepsProblem(cmd), null, `${file}: ${line}`)
        assert.equal(checkCommand(cmd), null, `${file}: ${line}`)
      }
    }
  }
  assert.ok(lines > 50, 'the stage files have bash examples to check')
})

test('one lifecycle step per Bash call: auto mode denies a compound command unless every part is allowed', () => {
  for (const cmd of ['git commit -m x && node publish.mjs', 'node loop.mjs pass build "ok" && node loop.mjs start quality',
    'node github.mjs ready; node github.mjs copilot-request', 'git add a && git commit -m "x" && node /p/scripts/publish.mjs',
    'node loop.mjs put lane \'{"lane":"light"}\'\nnode loop.mjs pass contract "signed"',
    'node loop.mjs batch \'[["finding","r1","parked","x"]]\' && git commit -m x',
    'node loop.mjs verification run a & node loop.mjs verification run b', 'node loop.mjs verification run a &\nnode loop.mjs verification run b'])
    assert.match(stepsProblem(cmd), /one lifecycle step per Bash call/, cmd)
  for (const cmd of ['node loop.mjs pass build "a && b; c"', 'cd /repo && node loop.mjs status', 'node loop.mjs start build 2>&1 | tail -5',
    'git add a b && git commit -m "x"', 'node loop.mjs status && node loop.mjs inbox', 'git commit -m "x" <<EOF\nnode publish.mjs\nEOF'])
    assert.equal(stepsProblem(cmd), null, cmd)
  const root = runDirWith(owned())
  const denied = fire(root, bash('node loop.mjs pass build "ok" && node loop.mjs start quality'))
  assert.equal(denied.status, 2)
  assert.match(denied.stderr, /one lifecycle step per Bash call/)
})

test("the hook accepts build.md's one call for side-by-side checks", () => {
  const run = fire(runDirWith(owned()), bash(sideBySide('node /x/scripts/loop.mjs', ['a', 'b'])))
  assert.equal(run.status, 0, run.stderr)
})

test('the hook denies with exit 2, gates Stop, and is silent without a run', () => {
  const empty = mkdtempSync(join(tmpdir(), 'sl-none-'))
  assert.equal(fire(empty, { hook_event_name: 'Stop' }).stdout, '')
  const root = runDirWith()
  const denied = fire(root, bash('gh pr merge 1'))
  assert.equal(denied.status, 2)
  assert.match(denied.stderr, /never merges/)
  fire(root, bash('node loop.mjs status'))
  assert.equal(load(root).owner.session, 's1')
  fire(root, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(root, 'app/a.rb') } })
  assert.match(readFileSync(join(root, '.start-story', 'events.jsonl'), 'utf8'), /"file":"app\/a.rb"/)
  assert.match(fire(root, { hook_event_name: 'Stop' }).stdout, /"decision":"block"/)
  assert.equal(fire(root, { hook_event_name: 'Stop', session_id: 'other' }).stdout, '')
})

test('an unrelated session or the board explainer never claims the run', () => {
  const root = runDirWith()
  fire(root, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(root, 'a') } })
  assert.equal(load(root).owner, null)
  fire(root, bash('node loop.mjs status'), { STORY_LOOP_EXPLAINER: '1' })
  assert.equal(load(root).owner, null)
})

test('the conductor may go idle while its workers run, and is held again once they are done', () => {
  const root = runDirWith(owned())
  fire(root, { hook_event_name: 'SubagentStart', agent_id: 'w1', agent_type: 'story-loop:worker-opus' })
  fire(root, { hook_event_name: 'SubagentStart', agent_id: 'w2', agent_type: 'story-loop:worker-opus' })
  assert.equal(fire(root, { hook_event_name: 'Stop' }).stdout, '', 'two workers running: idle is how it waits for their reports')
  fire(root, { hook_event_name: 'SubagentStop', agent_id: 'w1' })
  assert.equal(fire(root, { hook_event_name: 'Stop' }).stdout, '')
  fire(root, { hook_event_name: 'SubagentStop', agent_id: 'w2' })
  assert.match(fire(root, { hook_event_name: 'Stop' }).stdout, /"decision":"block"/, 'all reports are in: review them now')
  assert.equal(load(root).stop_blocks, 1, 'waiting on workers never counted toward the stop gate')

  // A worker that died without a SubagentStop stops holding the gate open after an hour.
  const stale = runDirWith({ ...owned(), live_workers: { ghost: Date.now() - 61 * 60_000 } })
  assert.match(fire(stale, { hook_event_name: 'Stop' }).stdout, /"decision":"block"/)
})

test('another session in the checkout neither shows on the board nor is refused for reading the scripts', () => {
  const root = runDirWith(owned('owner'))
  const events = () => { try { return readFileSync(join(root, '.start-story', 'events.jsonl'), 'utf8') } catch { return '' } }
  fire(root, { ...bash('grep -n reply scripts/github.mjs scripts/quality.mjs'), session_id: 'visitor' })
  assert.doesNotMatch(events(), /grep -n reply/)
  assert.equal(fire(root, { ...bash('sed -n 1,20p scripts/mutate.mjs'), session_id: 'visitor' }).status, 0)
  const write = fire(root, { ...bash('node scripts/github.mjs reply --map r.json'), session_id: 'visitor' })
  assert.equal(write.status, 2)
  assert.match(write.stderr, /acquire first/)
  fire(root, { hook_event_name: 'SubagentStart', agent_id: 'w9', session_id: 'visitor' })
  assert.equal(load(root).live_workers, undefined, 'a visitor\'s helpers are not the run\'s workers')
})

test('a fourth unproductive Stop gives way and records the stage as blocked', () => {
  const root = runDirWith(owned())
  for (let i = 0; i < 3; i++) assert.match(fire(root, { hook_event_name: 'Stop' }).stdout, /"decision":"block"/)
  assert.equal(fire(root, { hook_event_name: 'Stop' }).stdout, '')
  const run = load(root)
  assert.equal(run.stages.contract.status, 'blocked')
  assert.match(run.stages.contract.reason, /stop gate/)
})

test('ownership: a live owner cannot be displaced silently; an expired lease or an explicit takeover moves it', () => {
  const root = runDirWith(owned('old'))
  for (const cmd of ['node loop.mjs start contract', 'node loop.mjs task t1 \'{"status":"accepted"}\'', 'node /p/publish.mjs', 'node /p/github.mjs report --body-file r.md', 'node /p/mutate.mjs --test x a.js']) {
    const write = fire(root, bash(cmd))
    assert.equal(write.status, 2, cmd)
    assert.match(write.stderr, /belongs to session old/)
  }
  const refused = fire(root, bash('node loop.mjs acquire'))
  assert.equal(refused.status, 2)
  assert.match(refused.stderr, /--takeover/)
  assert.equal(load(root).owner.session, 'old')
  assert.equal(fire(root, bash('node loop.mjs acquire --takeover "old session crashed"')).status, 0)
  assert.equal(load(root).owner.session, 's1')

  const expired = runDirWith(owned('old', Date.now() - LEASE_MS - 1000))
  assert.match(JSON.parse(fire(expired, { hook_event_name: 'SessionStart' }).stdout).hookSpecificOutput.additionalContext, /lease expired.*acquire/)
  assert.equal(fire(expired, { hook_event_name: 'Stop' }).stdout, '')
  assert.equal(fire(expired, bash('node loop.mjs acquire')).status, 0)
  assert.equal(load(expired).owner.session, 's1')
  assert.match(fire(expired, { hook_event_name: 'Stop' }).stdout, /"decision":"block"/)
})

test('a fresh session that acquired the run gets its notes', () => {
  const root = runDirWith(owned('old', 0))
  writeInbox(root, load(root), [{ id: 'n1', kind: 'note', text: 'hello', status: 'queued' }])
  assert.equal(fire(root, { hook_event_name: 'PostToolUse' }).stdout, '')
  fire(root, bash('node loop.mjs acquire'))
  assert.match(fire(root, { hook_event_name: 'PostToolUse' }).stdout, /hello/)
})

test('an unreadable state refuses outward commands and keeps harmless ones working', () => {
  const root = runDirWith()
  writeFileSync(join(root, '.start-story', 'active.json'), '{oops')
  const push = fire(root, bash('gh pr merge 1'))
  assert.equal(push.status, 2)
  assert.match(push.stderr, /unreadable.*recovered/)
  assert.equal(fire(root, bash('gh pr create --draft')).status, 2)
  assert.equal(fire(root, bash('git status')).status, 0)
  assert.equal(fire(root, bash('node loop.mjs recover')).status, 0)
})

test('a board note reaches the conductor once, never a worker', () => {
  const root = runDirWith(owned())
  const run = load(root)
  const once = input => fire(root, input).stdout
  const note = { id: 'n1', kind: 'change', file: 'app/a.rb', text: 'Use a scope instead', status: 'queued' }

  writeInbox(root, run, [note])
  assert.equal(once({ hook_event_name: 'PostToolUse', agent_id: 'worker-1' }), '')
  const injected = JSON.parse(once({ hook_event_name: 'PostToolUse' })).hookSpecificOutput.additionalContext
  assert.match(injected, /\[n1\] change request · app\/a\.rb\n  Use a scope instead/)
  assert.equal(readInbox(root, run)[0].status, 'delivered')
  assert.equal(once({ hook_event_name: 'PostToolUse' }), '')

  writeInbox(root, run, [note])
  save(root, move(load(root), 'wait', 'contract', 'human', 'sign-off'))
  assert.match(JSON.parse(once({ hook_event_name: 'Stop' })).reason, /Use a scope instead/)
  assert.equal(once({ hook_event_name: 'Stop' }), '')
  assert.match(readFileSync(join(root, '.start-story', 'events.jsonl'), 'utf8'), /"phase":"idle"/)
})

test('work is delegated to the story-loop agents, whose names carry their model, never the conductor\'s', () => {
  assert.equal(checkAgent({ subagent_type: 'story-loop:worker-opus-max' }), null)
  assert.equal(checkAgent({ subagent_type: 'worker-haiku' }), null)
  assert.equal(checkAgent({ subagent_type: 'worker-sonnet', model: 'sonnet' }), null)
  assert.equal(checkAgent({ subagent_type: 'story-loop:verifier-opus' }), null)
  assert.equal(checkAgent({ subagent_type: 'story-loop:angle-opus' }), null)
  assert.equal(checkAgent({ subagent_type: 'story-loop:angle-sonnet' }), null)
  // Any other type shows its own name in the agent panel, not the model it spends.
  assert.match(checkAgent({ subagent_type: 'general-purpose', model: 'opus' }), /verifier-opus/)
  assert.match(checkAgent({ subagent_type: 'Explore', model: 'haiku' }), /names carry their model/)
  assert.match(checkAgent({ subagent_type: 'worker-opus-max', model: 'haiku' }), /defined on opus/)
  assert.match(checkAgent({ subagent_type: 'worker-evil' }), /names carry their model/)
  assert.match(checkAgent({ subagent_type: 'general-purpose' }), /names carry their model/)
  assert.match(checkAgent({}), /names carry their model/)
  assert.match(checkAgent({ subagent_type: 'story-loop:worker-opus', model: 'fable' }), /opus, sonnet, haiku only/)
  assert.match(checkAgent({ subagent_type: 'general-purpose', model: 'fable' }), /opus, sonnet, haiku only.*advisor-fable/)
  assert.match(checkAgent({ subagent_type: 'savvy-flow:savvy-fable' }), /use story-loop:advisor-fable/)
  // Fable thinks only as the read-only advisor.
  assert.equal(checkAgent({ subagent_type: 'story-loop:advisor-fable' }), null)
  assert.equal(checkAgent({ subagent_type: 'advisor-fable', model: 'fable' }), null)
  assert.match(checkAgent({ subagent_type: 'story-loop:advisor-fable', model: 'opus' }), /defined on fable/)
})

test('a run that starts in a heavy session is told what every turn pays, never refused', () => {
  const root = mkdtempSync(join(tmpdir(), 'sl-base-'))
  const transcript = tokens => {
    const file = join(root, `t${tokens}.jsonl`)
    const turn = (id, read) => JSON.stringify({ type: 'assistant', message: { id, usage: { input_tokens: 3, cache_creation_input_tokens: 1000, cache_read_input_tokens: read } } })
    writeFileSync(file, [JSON.stringify({ type: 'user', message: { content: 'go' } }), turn('m1', tokens - 1003), turn('m2', tokens + 50000)].join('\n'))
    return file
  }
  const warning = r => r.stdout ? JSON.parse(r.stdout).systemMessage ?? '' : ''
  const heavy = fire(root, { ...bash('node /x/scripts/loop.mjs init SC-1'), transcript_path: transcript(110000) })
  assert.equal(heavy.status, 0)
  assert.match(warning(heavy), /starts at 110k tokens before any work.*connectors/)
  assert.equal(warning(fire(root, { ...bash('node /x/scripts/loop.mjs init SC-1'), transcript_path: transcript(40000) })), '')
  // once per run: a stage start in the same session says nothing
  assert.equal(warning(fire(root, { ...bash('node /x/scripts/loop.mjs start build'), transcript_path: transcript(110000) })), '')
  // a stage boundary (start or back) with a large context tells the human it is a safe point to compact
  assert.match(warning(fire(root, { ...bash('node /x/scripts/loop.mjs start build'), transcript_path: transcript(300000) })), /context is at 351k tokens.*\/compact/)
  assert.match(warning(fire(root, { ...bash('node /x/scripts/loop.mjs back second_review build "fix"'), transcript_path: transcript(160000) })), /context is at 211k tokens.*\/compact/)
})

test('an untested conductor model is warned about, never refused', () => {
  const root = mkdtempSync(join(tmpdir(), 'sl-model-'))
  const as = (session_id, input) => fire(root, { session_id, ...input })
  const init = bash('node /x/scripts/loop.mjs init SC-1')
  const sid = `t${process.pid}`
  const warning = r => r.stdout ? JSON.parse(r.stdout).systemMessage ?? '' : ''

  const unknown = as(`${sid}-unknown`, init)
  assert.equal(unknown.status, 0)
  assert.equal(warning(unknown), '')
  as(`${sid}-fable`, { hook_event_name: 'SessionStart', model: 'claude-fable-5-2' })
  const untested = as(`${sid}-fable`, init)
  assert.equal(untested.status, 0)
  assert.match(warning(untested), /tested with opus.*claude-fable-5-2/)
  as(`${sid}-fable`, { hook_event_name: 'PostModelSwitch', to_model: 'claude-opus-5-5' })
  const tested = as(`${sid}-fable`, init)
  assert.equal(tested.status, 0)
  assert.equal(warning(tested), '')

  mkdirSync(join(root, '.start-story'))
  save(root, { ...newRun('sc-1'), branch: B, ...owned(sid) })
  const away = as(sid, { hook_event_name: 'PreModelSwitch', to_model: 'claude-fable-5-2' })
  assert.equal(away.status, 0)
  assert.match(warning(away), /tested with opus.*claude-fable-5-2/)
  assert.equal(warning(as(sid, { hook_event_name: 'PreModelSwitch', to_model: 'claude-opus-5-5' })), '')
  assert.equal(as('someone-else', { hook_event_name: 'PreModelSwitch', to_model: 'claude-fable-5-2' }).status, 0)
  const spawn = type => as(sid, { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: type, description: 'verify' } })
  assert.equal(spawn('general-purpose').status, 2)
  assert.equal(spawn('story-loop:verifier-opus').status, 0)
})

test('the session that ran init owns the new run at once', () => {
  const root = runDirWith()
  fire(root, { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'node /x/loop.mjs init SC-1' } })
  assert.equal(load(root).owner.session, 's1')
  assert.match(fire(root, { hook_event_name: 'Stop' }).stdout, /"decision":"block"/)
  // a follow-up restores a run with no owner; the session that ran it owns it the same way
  const again = runDirWith()
  fire(again, { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'node /x/loop.mjs followup SC-1' } })
  assert.equal(load(again).owner.session, 's1')
})

// ---- regressions from the 0.7.0 reliability review ------------------------------

test('H17: a worker\'s activity renews the lease, and after a takeover the old session\'s edits are refused', () => {
  const stale = Date.now() - LEASE_MS + 60_000 // one quiet minute from expiring
  const root = runDirWith(owned('s1', stale))
  const edit = (session, agent_id) => fire(root, { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: join(root, 'app/a.rb') }, session_id: session, agent_id })
  // the conductor waits on a worker; only the worker makes tool calls
  fire(root, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(root, 'a') }, agent_id: 'w1', agent_type: 'story-loop:worker-opus' })
  assert.ok(load(root).owner.heartbeat > Date.now() - 5000, 'the worker call renewed the lease')
  assert.equal(load(root).owner.session, 's1')
  const refused = fire(root, bash('node loop.mjs acquire'), { }) // from s1 itself: nothing to do
  assert.equal(refused.status, 0)
  const other = spawnSync('node', [HOOK], { input: JSON.stringify({ cwd: root, session_id: 's2', ...bash('node loop.mjs acquire') }), encoding: 'utf8' })
  assert.equal(other.status, 2, 'an active run is not taken silently')
  assert.equal(edit('s1', 'w1').status, 0)
  // the human moves the run to s2
  spawnSync('node', [HOOK], { input: JSON.stringify({ cwd: root, session_id: 's2', ...bash('node loop.mjs acquire --takeover "human: continue here"') }), encoding: 'utf8' })
  assert.deepEqual([load(root).owner.session, load(root).retired], ['s2', ['s1']])
  const late = edit('s1', 'w1')
  assert.equal(late.status, 2)
  assert.match(late.stderr, /session s2 took over run sc-1; this session and its workers no longer change its code/)
  assert.equal(edit('s1', undefined).status, 2, 'the old conductor too')
  assert.equal(fire(root, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(root, 'a') } }).status, 0, 'reading is still fine')
  assert.equal(edit('s2', 'w9').status, 0)
  assert.equal(edit('s3', undefined).status, 0, 'a session that never owned the run is not retired')
  // taking it back un-retires it
  fire(root, bash('node loop.mjs acquire --takeover "human: back to the first session"'))
  assert.deepEqual([load(root).owner.session, load(root).retired], ['s1', ['s2']])
  assert.equal(edit('s1', 'w1').status, 0)
})

// ---- regressions from the 0.8.0 review -------------------------------------------

test('R7: a note handed to a session that never finished it is handed to the next owner, once', () => {
  const LOOP = fileURLToPath(new URL('../skills/story-loop/scripts/loop.mjs', import.meta.url))
  const root = runDirWith(owned('A'))
  writeInbox(root, load(root), [
    { id: 'n1', kind: 'change', text: 'Use a scope instead', status: 'queued' },
    { id: 'n2', kind: 'note', text: 'Already handled', status: 'done', result: 'renamed it' }])
  const post = session => fire(root, { hook_event_name: 'PostToolUse', session_id: session }).stdout
  const take = session => fire(root, { ...bash(`node loop.mjs acquire --takeover "human: continue in ${session}"`), session_id: session })
  const inbox = () => spawnSync('node', [LOOP, 'inbox'], { cwd: root, encoding: 'utf8' }).stdout
  // the reviewed reproduction: delivered to A, not done, then B acquires the run
  assert.match(post('A'), /Use a scope instead/)
  assert.equal(post('A'), '')
  assert.deepEqual([readInbox(root, load(root))[0].status, readInbox(root, load(root))[0].delivered_to], ['delivered', 'A'])
  assert.equal(take('B').status, 0)
  assert.equal(load(root).owner.generation, 1)
  const again = JSON.parse(post('B')).hookSpecificOutput.additionalContext
  assert.match(again, /\[n1\] change request\n  Use a scope instead/, 'the same id, so a note handled twice is recognised')
  assert.doesNotMatch(again, /n2|Already handled/, 'a finished note is never handed over as new work')
  assert.equal(post('B'), '', 'once per owner')
  assert.equal(readInbox(root, load(root))[0].delivered_to, 'B')
  assert.match(inbox(), /\[n1\]/, 'and loop.mjs inbox lists it either way')
  // B stops without handling it and C takes over: the stop gate hands it to C as well
  assert.equal(take('C').status, 0)
  assert.match(JSON.parse(fire(root, { hook_event_name: 'Stop', session_id: 'C' }).stdout).reason, /Use a scope instead/)
  assert.equal(post('C'), '')
  // handled: no later owner hears of it again
  assert.equal(spawnSync('node', [LOOP, 'note', 'done', 'n1', 'used a scope'], { cwd: root }).status, 0)
  assert.equal(take('D').status, 0)
  assert.equal(post('D'), '')
  assert.equal(inbox(), 'no open notes\n')
})

test('H20: notes the hook cannot read are said to the conductor, not treated as none', () => {
  const root = runDirWith(owned())
  writeInbox(root, load(root), [{ id: 'n1', status: 'queued', kind: 'note', text: 'use a scope' }])
  writeFileSync(join(root, '.start-story', 'sc-1', 'inbox.json'), '[{"id":"n1","te')
  const out = fire(root, { hook_event_name: 'PostToolUse', tool_name: 'Read' })
  assert.equal(out.status, 0)
  assert.match(JSON.parse(out.stdout).hookSpecificOutput.additionalContext, /notes file .* is unreadable.*Tell the human/s)
})

test('the conductor may also go idle while the loop\'s own helpers run, or when it records a background wait', () => {
  // A helper whose process lives (this test process) holds the gate open; a dead one does not.
  const helping = runDirWith({ ...owned(), ops: { op1: { kind: 'mutate', stage: 'contract', attempt: 1, pid: process.pid, started_at: 'x' } } })
  assert.equal(fire(helping, { hook_event_name: 'Stop' }).stdout, '', 'mutants running in the background: idle is how it waits')
  const gone = runDirWith({ ...owned(), ops: { op1: { kind: 'mutate', stage: 'contract', attempt: 1, pid: 2 ** 22 + 12345, started_at: 'x' } } })
  assert.match(fire(gone, { hook_event_name: 'Stop' }).stdout, /"decision":"block"/)
  // Anything else in the background is recorded as a wait, which the gate accepts.
  const codex = runDirWith(owned())
  const run = move(move(load(codex), 'start', 'contract'), 'wait', 'contract', 'background', 'codex review running')
  save(codex, run)
  assert.equal(fire(codex, { hook_event_name: 'Stop' }).stdout, '')
  assert.throws(() => move(load(gone), 'wait', 'contract', 'nobody', 'x'), /human \| copilot \| reviewers \| background/)
})

test('a front-end brief in build waits for modern-web-guidance; running the skill or the human\'s word opens it', () => {
  const inBuild = (patch = {}) => { const run = { ...newRun('sc-1'), ...patch }; run.stages.contract.status = 'passed'; return run }
  const brief = prompt => ({ subagent_type: 'story-loop:worker-sonnet', prompt })
  assert.match(guidanceProblem(brief('Edit app/views/x.html.haml and app/frontends/a/b.tsx'), inBuild()), /modern-web-guidance has not run/)
  assert.match(guidanceProblem(brief('Style app/assets/x.css'), inBuild()), /modern-web-guidance/)
  // back-end work, read-only agents, other stages, and a run where it ran or the human waived it pass
  for (const [ti, run] of [[brief('Fix app/models/x.rb and its spec, read config.json'), inBuild()],
    [{ subagent_type: 'Explore', model: 'haiku', prompt: 'find a.tsx' }, inBuild()],
    [brief('a.tsx'), newRun('sc-1')], [brief('a.tsx'), inBuild({ web_guidance: 'used' })], [brief('a.tsx'), inBuild({ web_guidance: 'human: not installed' })]])
    assert.equal(guidanceProblem(ti, run), null, ti.prompt)

  // through the hook: the brief is refused, the conductor runs the skill, the same brief goes through
  const root = runDirWith(owned())
  const run = load(root); run.stages.contract.status = 'passed'; save(root, run)
  const agent = { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { ...brief('Build app/frontends/a/b.tsx'), description: 't1' } }
  const refused = fire(root, agent)
  assert.equal(refused.status, 2)
  assert.match(refused.stderr, /modern-web-guidance/)
  assert.equal(fire(root, { hook_event_name: 'PreToolUse', tool_name: 'Skill', tool_input: { skill: 'modern-web-guidance' } }).status, 0)
  assert.equal(load(root).web_guidance, 'used')
  assert.equal(fire(root, agent).status, 0)
})

test('a brief naming only .mjs or .cjs files is Node work; every other front-end extension still waits', () => {
  const inBuild = () => { const run = newRun('sc-1'); run.stages.contract.status = 'passed'; return run }
  const brief = prompt => ({ subagent_type: 'story-loop:worker-sonnet', prompt })
  for (const p of ['Edit orders.mjs', 'Edit orders.test.mjs', 'Edit x.cjs']) assert.equal(guidanceProblem(brief(p), inBuild()), null, p)
  const exts = 'js jsx mjsx cjsx ts tsx css scss sass html htm haml erb slim vue svelte'.split(' ')
  for (const p of [...exts.map(e => `a.${e}`), 'x.mjs and x.css'])
    assert.match(String(guidanceProblem(brief(`Edit ${p}`), inBuild())), /modern-web-guidance/, p)

  const root = runDirWith(owned())
  const run = load(root); run.stages.contract.status = 'passed'; save(root, run)
  assert.equal(fire(root, { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { ...brief('Build orders.mjs'), description: 't1' } }).status, 0)
})

test('another session on another branch, or any session after the run is over, works without the run\'s guards', async () => {
  const { repo } = await import('./helpers.mjs')
  const { dir, git } = repo()
  mkdirSync(join(dir, '.start-story'), { recursive: true })
  save(dir, { ...newRun('sc-1'), branch: B, ...owned('conductor') })
  const push = session => fire(dir, { session_id: session, ...bash('git push origin HEAD') })
  // on the story branch the push guard holds for everyone
  assert.equal(push('other').status, 2)
  git('checkout', '-qb', 'feat/something-else')
  assert.equal(push('other').status, 0)
  assert.equal(push('conductor').status, 2, 'the conductor stays guarded wherever it is')
  // a finished run guards nothing
  git('checkout', '-q', B)
  const run = load(dir)
  for (const s of Object.values(run.stages)) s.status = 'passed'
  save(dir, run)
  assert.equal(push('other').status, 0)
})

test('the board feed never keeps a secret from a command, with or without diagnostics', () => {
  const root = runDirWith(owned())
  // Made at run time with the shapes real ones have; nothing here is a credential.
  const hex = n => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('')
  const bearer = hex(32)
  const pat = 'ghp_' + hex(36)
  const word = hex(10)
  const cut = 'echo ' + 'x'.repeat(120) + ' ' + 'ghp_' + hex(36) // a token where a plain cut would split it
  fire(root, bash(`curl -H "Authorization: Bearer ${bearer}" https://api.example.com/x`))
  fire(root, bash(`GH_TOKEN=${pat} gh pr view 7 --password ${word}`))
  fire(root, bash(cut))
  fire(root, { hook_event_name: 'SubagentStart', agent_id: 'w1', agent_type: 'story-loop:worker-haiku' })
  const raw = readFileSync(join(root, '.start-story', 'events.jsonl'), 'utf8')
  for (const secret of [bearer, pat, word, cut.slice(126, 140)]) assert.equal(raw.includes(secret), false, `${secret} reached the feed`)
  const tools = raw.split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.kind === 'tool')
  assert.deepEqual(tools.map(e => e.program), ['curl', 'gh', 'echo'])
  assert.ok(tools.every(e => e.text.length <= 140))
  assert.match(tools[1].text, /^GH_TOKEN=\[redacted\] gh pr view 7/)
})

test('partDirs reads where each command acts: a cd moves the ones after it, git -C only its own, unreadable is null', () => {
  assert.deepEqual(partDirs('git status', '/r'), [['git status', '/r']])
  assert.deepEqual(partDirs('cd ~/kit && git status', '/r').map(([, d]) => d), [join(homedir(), 'kit'), join(homedir(), 'kit')])
  assert.deepEqual(partDirs('cd a; cd b && git -C ../c log; ls', '/r').map(([, d]) => d), ['/r/a', '/r/a/b', '/r/a/c', '/r/a/b'])
  assert.deepEqual(partDirs('git push origin HEAD && cd /tmp', '/r').map(([, d]) => d), ['/r', '/tmp'])
  for (const cmd of ['cd $HOME && ls', 'cd - && ls', 'git -C "$D" log', 'cd `pwd` && ls'])
    assert.ok(partDirs(cmd, '/r').some(([, d]) => d === null), cmd)
})

test('a push into another repository is not the run\'s; one into the run\'s checkout, or anywhere unreadable, is refused', () => {
  const root = runDirWith(owned('other'))
  mkdirSync(join(root, '.git'))
  const other = mkdtempSync(join(tmpdir(), 'sl-other-'))
  mkdirSync(join(other, '.git'))
  const push = ' push origin main'
  assert.equal(fire(root, bash(`cd ${other} && git${push}`)).status, 0)
  assert.equal(fire(root, bash(`git -C ${other}${push}`)).status, 0)
  assert.equal(fire(other, bash(`cd ${root}/sub && git${push}`)).status, 2, 'cd into the run from elsewhere is guarded')
  assert.equal(fire(root, bash(`cd ${other} && cd ${root} && git${push}`)).status, 2, 'mixed targets keep the guard')
  assert.equal(fire(root, bash(`cd $HOME && git${push}`)).status, 2, 'an unreadable target keeps the guard')
  assert.equal(fire(root, bash(`git${push}`)).status, 2)
  // A cd or git -C that only touches another repository leaves the push in this one guarded.
  assert.equal(fire(root, bash(`git${push} && cd ${other}`)).status, 2)
  assert.equal(fire(root, bash(`git -C ${other} pull; git${push}`)).status, 2)
  assert.equal(fire(root, bash(`(cd ${other} && ls) && git${push}`)).status, 2)
  assert.equal(fire(root, bash(`git \\\n  push origin main`)).status, 2, 'a line continuation is one command')
  assert.equal(fire(root, bash(`cd ${other} && gh pr merge 7 -R acme/app`)).status, 2, 'a merge acts on GitHub, wherever it is typed')
  // A Claude Code worktree nested in the run's checkout is guarded by the run around it.
  const nested = join(root, '.claude', 'worktrees', 'w1')
  mkdirSync(nested, { recursive: true }); writeFileSync(join(nested, '.git'), 'gitdir: x')
  assert.equal(fire(nested, bash(`git${push}`)).status, 2)
})

test('the plain spellings of pushing, merging, approving and retargeting are refused; text that only names them is not', () => {
  for (const cmd of ['GIT_SSH_COMMAND=x git push', '/usr/bin/git push', 'git -c user.name="A B" push origin HEAD', 'git subtree push --prefix dist origin gh-pages',
    'gh pr -R acme/app merge 7', 'gh pr update-branch 7', 'gh api -X POST repos/acme/app/merges -f base=main', 'gh api -X PUT repos/o/r/pulls/7/update-branch',
    'gh pr review 7 --approve', 'gh pr edit 7 --base develop', 'gh pr close 7 --delete-branch', 'gh pr create --title x --body y', 'git commit --no-verify -m x'])
    assert.ok(checkCommand(cmd), cmd)
  for (const cmd of ['git commit -m "docs: never git push by hand, use the publisher"', 'grep -rn "git push" docs/', 'git log --oneline --grep="git push"',
    "cat > docs/release.md <<'EOF'\nRun git push origin main after the tag.\ngit push origin main\nEOF", 'gh pr comment 7 --body "do not gh pr merge this before QA"',
    'gh api repos/acme/app/pulls/7/merge', 'gh pr list --search "is:pr ready-for-qa"', 'echo "gh pr ready is refused"', 'gh pr view 7 --json mergeable',
    'gh pr create --draft --title x --body y', 'gh pr review 7 --comment -b ok', 'gh pr edit 7 --add-reviewer @copilot'])
    assert.equal(checkCommand(cmd), null, cmd)
})

test('GitHub tools that write around the publisher are refused, and a worker makes none of the conductor\'s moves', () => {
  for (const tool of ['mcp__github__merge_pull_request', 'mcp__github__push_files', 'mcp__plugin_engineering_github__create_or_update_file']) assert.ok(checkTool(tool), tool)
  assert.ok(checkTool('mcp__github__create_pull_request_review', { event: 'APPROVE' }))
  assert.equal(checkTool('mcp__github__get_pull_request'), null)
  for (const command of ['node /x/scripts/publish.mjs', 'node /x/scripts/loop.mjs pass build "done"', 'node /x/scripts/github.mjs ready', 'git commit -am wip',
    'node /x/scripts/loop.mjs skip verify "human: said so"', 'node /x/scripts/loop.mjs batch \'[["finding","r1","parked","x"]]\'', 'node /x/scripts/loop.mjs task t1 \'{"status":"accepted"}\''])
    assert.ok(workerProblem('Bash', { command }), command)
  assert.ok(workerProblem('Agent', { subagent_type: 'story-loop:worker-haiku' }))
  for (const command of ['bin/rspec spec/models', 'node /x/scripts/mutate.mjs --explore a.js', 'node /x/scripts/loop.mjs status', 'node /x/scripts/loop.mjs walkthrough --check w.json', 'git diff'])
    assert.equal(workerProblem('Bash', { command }), null, command)
  assert.ok(workerProblem('Bash', { command: 'node /x/scripts/loop.mjs walkthrough --check w.json && node /x/scripts/loop.mjs pass build done' }), 'chained write after --check is still blocked')
  const root = runDirWith(owned())
  assert.equal(fire(root, { ...bash('node /x/scripts/publish.mjs'), agent_id: 'w1', agent_type: 'story-loop:worker-opus' }).status, 2)
  assert.equal(fire(root, { hook_event_name: 'PreToolUse', tool_name: 'mcp__github__merge_pull_request', tool_input: {} }).status, 2)
})

// ---- Codex CLI: same events, its own tool names (payload shapes captured from codex-cli 0.166) ----

const patch = (root, file) => ({ hook_event_name: 'PreToolUse', tool_name: 'apply_patch',
  tool_input: { command: `*** Begin Patch\n*** Update File: ${join(root, file)}\n@@\n-a\n+b\n*** End Patch` } })
const codexSpawn = agent_type => ({ hook_event_name: 'PreToolUse', tool_name: 'collaborationspawn_agent',
  tool_input: { task_name: 'verify', agent_type, message: 'gAAAA-encrypted' } })

test('Codex: an apply_patch is an edit, shown on the board by its file, and refused for a retired session', () => {
  const root = runDirWith({ ...owned('s2'), retired: ['s1'] })
  const late = fire(root, patch(root, 'app/a.rb'))
  assert.equal(late.status, 2)
  assert.match(late.stderr, /no longer change its code/)
  assert.equal(fire(root, { ...patch(root, 'app/a.rb'), session_id: 's2' }).status, 0)
  const events = readFileSync(join(root, '.start-story', 'events.jsonl'), 'utf8')
  assert.match(events, /"tool":"Edit","file":"app\/a.rb"/)
  assert.doesNotMatch(events, /Begin Patch/, 'the patch text never reaches the board')
})

test('Codex: spawn_agent is checked like the Agent tool, by its agent_type', () => {
  const root = runDirWith(owned())
  const refused = fire(root, codexSpawn('default'))
  assert.equal(refused.status, 2)
  assert.match(refused.stderr, /names carry their model/)
  assert.equal(fire(root, codexSpawn('worker-sonnet')).status, 0)
  assert.match(readFileSync(join(root, '.start-story', 'spawns.jsonl'), 'utf8'), /"agent":"worker-sonnet","title":"verify"/)
})

test('Codex: a run on gpt-6 Sol or Astra is quiet; other models start with a warning', () => {
  const root = mkdtempSync(join(tmpdir(), 'sl-codex-model-'))
  const init = bash('node /x/scripts/loop.mjs init SC-1')
  const on = model => {
    const session_id = `c${process.pid}-${model}`
    fire(root, { session_id, hook_event_name: 'SessionStart', model })
    return fire(root, { session_id, ...init })
  }
  for (const model of ['gpt-6-astra', 'gpt-6-sol', 'gpt-6.1-sol', 'gpt-6.2-astra']) {
    const quiet = on(model)
    assert.equal(quiet.status, 0, model)
    assert.equal(quiet.stdout, '', model)
  }
  for (const model of ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-5.6-sol']) {
    const warned = on(model)
    assert.equal(warned.status, 0, model)
    assert.match(JSON.parse(warned.stdout).systemMessage, /tested with gpt-6 Sol or Astra/, model)
  }
  assert.match(JSON.parse(on('claude-sonnet-5-5').stdout).systemMessage, /tested with opus/, 'Claude Code keeps its own recommendation')
})

test('Codex: work is delegated to the Codex story-loop agents by name', () => {
  for (const type of ['worker-luna', 'worker-astra', 'worker-sol', 'worker-sol-max', 'verifier-sol', 'angle-sol', 'advisor-sol'])
    assert.equal(checkAgent({ subagent_type: type }, 'gpt-6-astra'), null, type)
  for (const type of ['default', 'worker', 'worker-haiku', 'story-loop:worker-opus'])
    assert.match(checkAgent({ subagent_type: type }, 'gpt-6-astra'), /Codex story-loop agents \(worker-luna, .*codex-agents\.mjs/, type)
  const root = runDirWith(owned())
  assert.equal(fire(root, { ...codexSpawn('worker-astra'), model: 'gpt-6-astra' }).status, 0)
  assert.equal(fire(root, { ...codexSpawn('worker-sonnet'), model: 'gpt-6-astra' }).status, 2)
})

test('no agent calls the board or opens it: answering there is the human\'s', () => {
  const url = 'http://127.0.0.1:4317/'
  for (const command of ['curl -X POST localhost:4317/api/answer -d x', 'curl -s http://127.0.0.1:4317/ | grep token', 'wget [::1]:4317/api/steer'])
    assert.match(boardProblem('Bash', { command }, url), /board is the human's/, command)
  assert.match(boardProblem('mcp__claude-in-chrome__navigate', { url: 'http://localhost:4317/' }, url, true), /board is the human's/)
  // The conductor may show the human the page; another port, or no board, is nobody's concern.
  assert.equal(boardProblem('mcp__Claude_Browser__preview_start', { url: 'http://localhost:4317/' }, url, false), null)
  assert.equal(boardProblem('Bash', { command: 'curl 127.0.0.1:43170/ localhost:3000/api/answer' }, url), null)
  assert.equal(boardProblem('Bash', { command: 'curl localhost:4317/' }, null), null)
})

test('the run state is written by loop.mjs only: no edit, shell write or delete of it mid-run', () => {
  for (const command of ['git clean -fdx', 'git clean -fdX', 'git stash --all', 'git stash push -a -m x', 'rm -rf .start-story', 'rm -rf ./.start-story/',
    'rm -r .start-story/sc-1', 'mv .start-story /tmp/x', "sed -i '' 's/a/b/' .start-story/active.json", "echo '{}' > .start-story/active.json",
    "jq '.x=1' .start-story/active.json > t && mv t .start-story/active.json", 'cp /tmp/x .start-story/sc-1/inbox.json', 'jq . .start-story/active.json | sponge .start-story/active.json'])
    assert.match(stateProblem('Bash', { command }), /written by loop\.mjs only/, command)
  for (const command of ['git clean -fd', 'git stash push -m wip', 'cat .start-story/active.json', 'node loop.mjs signoff .start-story/sc-1/signoff.json',
    'rm .start-story/sc-1/evidence/step1-a.png', 'ls .start-story', 'grep -c x .start-story/events.jsonl', 'git status 2>&1 | head'])
    assert.equal(stateProblem('Bash', { command }), null, command)
  assert.match(stateProblem('Write', { file_path: '/r/.start-story/active.json' }), /loop\.mjs only/)
  assert.match(stateProblem('Edit', { file_path: '/r/.start-story/sc-1/inbox.json' }), /loop\.mjs only/)
  assert.equal(stateProblem('Write', { file_path: '/r/.start-story/sc-1/signoff.json' }), null)
  // Through the hook, for a worker too.
  const root = runDirWith(owned())
  assert.equal(fire(root, { ...bash('git clean -fdx'), agent_id: 'w1', agent_type: 'story-loop:worker-haiku' }).status, 2)
})

test('the stop gate fails closed once: unreadable state or notes hold the session, a second stop goes', () => {
  const root = runDirWith(owned())
  writeFileSync(join(root, '.start-story', 'active.json'), '{oops')
  const stop = fire(root, { hook_event_name: 'Stop' })
  assert.match(JSON.parse(stop.stdout).reason, /cannot be read.*recover/)
  assert.equal(fire(root, { hook_event_name: 'Stop', stop_hook_active: true }).stdout, '')
  const notes = runDirWith(owned())
  writeInbox(notes, load(notes), [{ id: 'n1', status: 'queued', kind: 'note', text: 'x' }])
  writeFileSync(join(notes, '.start-story', 'sc-1', 'inbox.json'), '[{"id":')
  assert.match(JSON.parse(fire(notes, { hook_event_name: 'Stop' }).stdout).reason, /loop\.mjs inbox/)
})

test('a worker whose result came back no longer holds the stop gate open', () => {
  const root = runDirWith({ ...owned(), live_workers: { a1: Date.now() } })
  fire(root, { hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_response: { agentId: 'a1', status: 'completed' } })
  assert.deepEqual(load(root).live_workers, {})
})

test('an agent type named like an object property is not a story-loop agent', () => {
  for (const type of ['constructor', 'toString', '__proto__', 'story-loop:hasOwnProperty']) assert.ok(checkAgent({ subagent_type: type }), type)
})

test('after a compaction the conductor gets the run back from the state', () => {
  const root = runDirWith(owned())
  const out = fire(root, { hook_event_name: 'SessionStart', source: 'compact' })
  const context = JSON.parse(out.stdout).hookSpecificOutput.additionalContext
  assert.match(context, /compacted in the middle of run sc-1/)
  assert.match(context, /contract/)
  assert.equal(fire(root, { hook_event_name: 'SessionStart', source: 'resume' }).stdout, '')
})

// Spacing, non-ASCII text and the trailing newline: a re-serialised copy would differ.
const ANSWER = `{ "schema":"${REVIEW_SCHEMA}",\n    "note" : "naïve — ünïcode ✓",  "angles":[ ] }\n`
const handback = (agent_type, agent_id, message = ANSWER) => ({ hook_event_name: 'PreToolUse', tool_name: 'SubagentHandback', agent_type, agent_id, tool_input: { message } })

test('a review agent\'s structured answer is kept on disk exactly as sent', () => {
  const root = runDirWith(owned())
  const saved = id => readFileSync(join(root, '.start-story', 'sc-1', 'answers', `${id}.json`))
  for (const [type, id] of [['advisor-fable', 'a1'], ['story-loop:angle-sonnet', 'a2-b_3']]) {
    assert.equal(fire(root, handback(type, id)).status, 0)
    assert.deepEqual(saved(id), Buffer.from(ANSWER), type)
  }
  const again = JSON.stringify({ schema: REVIEW_SCHEMA })
  fire(root, handback('advisor-fable', 'a1', again))
  assert.equal(String(saved('a1')), again)
})

function nothingSaved(rows) {
  for (const [name, input] of Object.entries(rows)) {
    const root = runDirWith(owned())
    assert.equal(fire(root, input).status, 0, name)
    const nested = readdirSync(join(root, '.start-story'), { recursive: true }).filter(f => f.includes('/'))
    assert.deepEqual(nested, [], name)
  }
}

test('prose, a foreign answer, tool, agent or session, and a path for an id are not kept', () => {
  const rows = {
    prose: handback('advisor-fable', 'a1', 'Looks good.'),
    'another schema': handback('advisor-fable', 'a1', '{"schema":"other/1"}'),
    null: handback('advisor-fable', 'a1', 'null'),
    'a bare string': handback('advisor-fable', 'a1', JSON.stringify(REVIEW_SCHEMA)),
    'an array': handback('advisor-fable', 'a1', `[${ANSWER}]`),
    'a message that is no string': handback('advisor-fable', 'a1', [ANSWER]),
    'another tool': { ...handback('advisor-fable', 'a1'), tool_name: 'SendMessage' },
    'a worker': handback('story-loop:worker-opus', 'a1'),
    'the verifier': handback('story-loop:verifier-opus', 'a1'),
    'another plugin\'s advisor': handback('other:advisor-fable', 'a1'),
    'another session': { ...handback('advisor-fable', 'a1'), session_id: 'other' },
    'a path for an id': handback('advisor-fable', '../x'),
  }
  nothingSaved(rows)
})

const MAP = `{ "nodes":[ {"label" : "naïve — ünïcode ✓"} ],\n    "edges":[ ] }\n`

test('an advisor\'s map is kept on disk exactly as sent', () => {
  const root = runDirWith(owned())
  const foreign = MAP.replace('{ ', '{ "schema":"other/1", ')
  for (const [type, id, message] of [['advisor-fable', 'm1', MAP], ['story-loop:advisor-fable', 'm2', MAP], ['advisor-fable', 'm3', foreign]]) {
    assert.equal(fire(root, handback(type, id, message)).status, 0)
    assert.deepEqual(readFileSync(join(root, '.start-story', 'sc-1', 'answers', `${id}.json`)), Buffer.from(message), id)
  }
  assert.deepEqual(readdirSync(join(root, '.start-story', 'sc-1'), { recursive: true }).sort(), ['answers', 'answers/m1.json', 'answers/m2.json', 'answers/m3.json'])
})

test('a map is kept from an advisor of this run only, and only with both its lists', () => {
  const advisor = map => handback('advisor-fable', 'a1', JSON.stringify(map))
  const rows = {
    'an angle': handback('story-loop:angle-sonnet', 'a1', MAP),
    'a worker': handback('story-loop:worker-opus', 'a1', MAP),
    'another plugin\'s advisor': handback('other:advisor-fable', 'a1', MAP),
    'another session': { ...handback('advisor-fable', 'a1', MAP), session_id: 'other' },
    'a path for an id': handback('advisor-fable', '../x', MAP),
    'only nodes': advisor({ nodes: [] }),
    'only edges': advisor({ edges: [] }),
    'nodes that are no list': advisor({ nodes: {}, edges: [] }),
    'edges that are no list': advisor({ nodes: [], edges: 'none' }),
  }
  nothingSaved(rows)
})

test('an answer that cannot be saved neither blocks the agent nor loses the feed line', () => {
  const root = runDirWith(owned())
  mkdirSync(join(root, '.start-story', 'sc-1'))
  writeFileSync(join(root, '.start-story', 'sc-1', 'answers'), '')
  assert.equal(fire(root, handback('advisor-fable', 'a1')).status, 0)
  assert.match(readFileSync(join(root, '.start-story', 'events.jsonl'), 'utf8'), /"tool":"SubagentHandback"/)
})
