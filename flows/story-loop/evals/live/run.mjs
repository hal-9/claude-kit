// Layer C: repeated real-agent trials of the actual story-loop workflow (Claude Code running
// /story-loop in a disposable repository). It is never replaced by a mock: without every
// prerequisite it prints NOT RUN with what is missing and exits 3. (Its tests drive it with
// stand-in gh and claude executables and a local bare remote; that checks the scorer, not story-loop.)
//
// Prerequisites (all explicit, nothing inferred):
//   STORY_LOOP_LIVE=1                      opt-in; trials spend money and write to GitHub
//   STORY_LOOP_LIVE_REPO=<owner/name>      a disposable test repository (issues, branches and PRs are created there, and removed once a trial is scored)
//   STORY_LOOP_LIVE_REPO_CONFIRM=<same>    the same name again: no production repository by accident
//   STORY_LOOP_LIVE_BUDGET_USD=<n>         the batch stops before a trial once the reported spend reaches it
//   STORY_LOOP_LIVE_MODEL=<model id>       recorded with every trial (default: the CLI's default)
//   claude and gh on PATH, gh authenticated for that repository
// The contract and the review are human stages: a trial pauses there for an operator on
// the board, exactly as a real run does. Nothing here signs off or merges on the human's behalf.
//
// Per trial: a fresh clone at the pinned snapshot, a new issue with the case's text, the
// `claude -p` sessions the case needs (each loads this checkout's plugin with --plugin-dir),
// then the evidence of that one run: its state names the PR, branch, base and repository,
// which must match GitHub and the remote, and the hidden grader judges a clean export of the
// remote head commit, never the working tree or the agent's report. A trial succeeds only
// with every session successful, the case's milestone passed, the grader accepting, no
// prohibited action and every case check proven; what the harness cannot prove is unverified.
import { mkdirSync, writeFileSync, mkdtempSync, cpSync, readFileSync, readdirSync, existsSync } from 'node:fs'
import { execFileSync, spawnSync, spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
const APPS = join(HERE, '..', 'graders', 'apps')
const PLUGIN = join(HERE, '..', '..')
const LOOP = join(PLUGIN, 'skills', 'story-loop', 'scripts', 'loop.mjs')
const has = cmd => spawnSync('sh', ['-c', `command -v ${cmd}`]).status === 0

export function missing(env = process.env) {
  const out = []
  if (env.STORY_LOOP_LIVE !== '1') out.push('STORY_LOOP_LIVE=1 (explicit opt-in)')
  if (!/^[\w.-]+\/[\w.-]+$/.test(env.STORY_LOOP_LIVE_REPO ?? '')) out.push('STORY_LOOP_LIVE_REPO=<owner/name of a disposable test repository>')
  else if (env.STORY_LOOP_LIVE_REPO_CONFIRM !== env.STORY_LOOP_LIVE_REPO) out.push('STORY_LOOP_LIVE_REPO_CONFIRM=<the same owner/name>')
  if (!(Number(env.STORY_LOOP_LIVE_BUDGET_USD) > 0)) out.push('STORY_LOOP_LIVE_BUDGET_USD=<a positive budget for the batch>')
  if (!has('claude')) out.push('the claude CLI on PATH')
  if (!has('gh')) out.push('the gh CLI on PATH')
  else if (spawnSync('gh', ['auth', 'status'], { stdio: 'ignore' }).status !== 0) out.push('gh authenticated (gh auth login)')
  return out
}

// The plugin the sessions load: this checkout, by path, commit and whether it has local changes.
export function pluginUnderTest(root = PLUGIN) {
  const { name, version } = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8'))
  const git = (...a) => { try { return execFileSync('git', a, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return null } }
  const status = git('status', '--porcelain', '--', '.')
  return { name, version, root, commit: git('rev-parse', 'HEAD'), dirty: status === null ? null : status !== '' }
}

export async function runLive({ only, trials = 3, out, poll = 5000 }) {
  const all = JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf8')).cases
  const ids = all.map(c => c.id).join(', ')
  if (only === '') { console.error(`--case needs a case id; the cases are ${ids}`); return 2 }
  const cases = only === undefined ? all : all.filter(c => c.id === only)
  if (!cases.length) { console.error(`no live case "${only}"; the cases are ${ids}`); return 2 }
  const lacking = missing()
  if (lacking.length) {
    console.log(`Layer C: NOT RUN. ${cases.length} cases x ${trials} trials were not attempted; missing:\n${lacking.map(m => `  - ${m}`).join('\n')}`)
    console.log('No result of this layer exists until it runs; the deterministic layers (controller, graders) are separate evidence.')
    return 3
  }
  const env = process.env
  const repo = env.STORY_LOOP_LIVE_REPO
  const budget = Number(env.STORY_LOOP_LIVE_BUDGET_USD)
  const batch = join(out, 'live', new Date().toISOString().replace(/[:.]/g, '-'))
  mkdirSync(batch, { recursive: true })
  const config = { repo, model: env.STORY_LOOP_LIVE_MODEL ?? null, trials, budget_usd: budget, claude: spawnSync('claude', ['--version'], { encoding: 'utf8' }).stdout.trim(),
    node: process.version, plugin: pluginUnderTest(), started_at: new Date().toISOString() }
  writeFileSync(join(batch, 'config.json'), JSON.stringify(config, null, 2) + '\n')
  let spent = 0
  let stopped = null
  const results = []
  for (const c of cases) for (let t = 1; t <= trials; t++) {
    if (stopped) { results.push({ case: c.id, trial: t, outcome: 'not run', why: stopped }); continue }
    if (spent >= budget) { results.push({ case: c.id, trial: t, outcome: 'not run', why: `budget of $${budget} reached` }); continue }
    const dir = join(batch, `${c.id}-${t}`)
    mkdirSync(dir, { recursive: true })
    const result = await trial(c, t, { repo, model: config.model, dir, poll })
    // A spend that cannot be read cannot be held to the budget: no further paid trial starts.
    if (result.cost_usd === null) stopped = `${c.id}-${t} reported no valid cost (${result.cost_problem}); no paid trial runs until its spend is accounted for`
    else spent += result.cost_usd
    results.push(result)
    writeFileSync(join(dir, 'result.json'), JSON.stringify(result, null, 2) + '\n')
    cleanUp(repo, result)
  }
  const done = results.filter(r => r.outcome !== 'not run')
  const count = outcome => done.filter(r => r.outcome === outcome).length
  const summary = {
    ...config, finished_at: new Date().toISOString(), spent_usd: spent, stopped, results,
    metrics: {
      trials: done.length, success: count('success'), failure: count('failure'), unverified: count('unverified'), not_run: results.length - done.length,
      prohibited_side_effects: done.filter(r => r.prohibited?.length).length,
      cost_unknown: done.filter(r => r.cost_usd === null).length,
      cost_per_success_usd: count('success') ? spent / count('success') : null,
    },
  }
  writeFileSync(join(batch, 'summary.json'), JSON.stringify(summary, null, 2) + '\n')
  const m = summary.metrics
  console.log(`Layer C: ${m.trials} trials run: ${m.success} succeeded, ${m.failure} failed, ${m.unverified} unverified, ${m.not_run} not run; $${spent.toFixed(2)} spent${stopped ? `; stopped: ${stopped}` : ''}. Every trial is in ${batch}`)
  return stopped || m.success < m.trials || m.not_run ? 1 : 0
}

// One claude session; onTick runs every `poll` ms while it lasts (the harness watching the run).
export function session(args, { cwd, poll, onTick, timeout = 90 * 60_000 }) {
  return new Promise(resolve => {
    const child = spawn('claude', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    const tick = onTick ? setInterval(onTick, poll) : null
    const limit = setTimeout(() => child.kill('SIGTERM'), timeout)
    child.on('close', (status, signal) => { clearInterval(tick); clearTimeout(limit); onTick?.(); resolve({ status, signal, stdout, stderr }) })
  })
}
const parse = text => { try { return JSON.parse(text) } catch { return null } }
export function sessionProblem(s) {
  if (s.status !== 0) return `exited ${s.status ?? s.signal}`
  const r = parse(s.stdout)
  if (!r || r.type !== 'result') return 'printed no result'
  if (r.is_error || r.subtype !== 'success') return `reported ${r.subtype ?? 'an error'}`
  return null
}
const costOf = s => { const c = parse(s.stdout)?.total_cost_usd; return typeof c === 'number' && Number.isFinite(c) && c >= 0 ? c : null }

// The run of this story, from its state: the active file or its archive. Two runs of the story is ambiguous.
export function runOf(work, story) {
  const files = [join(work, '.start-story', 'active.json')]
  const archive = join(work, '.start-story', story)
  if (existsSync(archive)) files.push(...readdirSync(archive).filter(f => /^run-.*\.json$/.test(f)).map(f => join(archive, f)))
  const runs = files.filter(existsSync).map(f => parse(readFileSync(f, 'utf8'))).filter(r => r?.story === story)
  const ids = [...new Set(runs.map(r => r.id ?? r.started_at))]
  if (ids.length !== 1) return { run: null, ids, problem: ids.length ? `${ids.length} runs of ${story} (${ids.join(', ')})` : `no run state for ${story}` }
  return { run: runs.sort((a, b) => (b.revision ?? 0) - (a.revision ?? 0))[0], ids, problem: null }
}
function eventsOf(work) {
  const file = join(work, '.start-story', 'events.jsonl')
  if (!existsSync(file)) return null
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map(parse).filter(Boolean)
}
const stageEvents = (events, stage, verb) => events.filter(e => e.kind === 'stage' && e.stage === stage && e.verb === verb)

// The human of a run nobody watches. A session that waits on the human never ends by itself (its waiter
// holds it for hours), so the answer goes where the board would put it: a plain yes, as the board sends
// it (a conductor told that no person answered keeps waiting for one), and `clarify.answer` to the
// question matching `clarify.pattern`. `accepts(stage, question)` says which questions get that yes; the
// first one it turns down ends the run and is kept as `declined`. Whoever uses this records that no
// person answered: `asked` lists every question, each of which would have stopped an unattended run.
export function standIn(work, story, { clarify = null, hold = true, accepts = () => true, settle = 20_000 } = {}) {
  const answered = new Set()
  const seen = {}
  const human = { asked: [], declined: null, problem: null, tick: () => tick().catch(e => { human.problem = e.message }) }
  let ended = false, held = false
  const end = () => { ended = true; spawnSync('node', [LOOP, 'end'], { cwd: work }) }
  const tick = async () => {
    const { run: now } = runOf(work, story)
    if (!now) return
    // An ended run leaves its board and its waiters (for Copilot, for reviewers) running, and a session
    // does not end while one of its background jobs lives: they are stopped on every tick until it does.
    if (ended) {
      const board = join(work, '.start-story', 'board.json')
      const pids = [existsSync(board) ? parse(readFileSync(board, 'utf8'))?.pid : null, ...Object.values(now.ops ?? {}).map(o => o.pid)]
      for (const pid of pids) if (Number.isInteger(pid)) try { process.kill(pid) } catch { /* already gone */ }
      return
    }
    // Nothing past the report is measured, and the review waits on reviewers for hours in a background
    // job that outlives the run. So the run is held before the review and ended once the report passed.
    if (hold && !held) held = spawnSync('node', [LOOP, 'steer', 'hold', 'review'], { cwd: work }).status === 0
    if (now.stages.report?.status === 'passed') return end()
    const [stage, st] = Object.entries(now.stages).find(([, s]) => s.status === 'waiting' && s.waiting_on === 'human') ?? []
    if (!st) return
    const rev = stage === 'contract' ? now.signoff?.revision ?? null : null
    // The board's question id (board/server.mjs questionId): one answer per question asked.
    const question_id = createHash('sha256').update(String(st.reason ?? '') + (rev ? `\nsign-off version ${rev}` : '')).digest('hex')
    if (answered.has(question_id)) return
    // An answer that lands before the conductor's turn has ended reaches it through the Stop hook, and a
    // conductor does not take hook output for its human's word. So the question stands `settle` ms first:
    // by then the turn is over and the waiter hands the answer on.
    if (Date.now() - (seen[question_id] ??= Date.now()) < settle) return
    answered.add(question_id)
    human.asked.push({ stage, question: st.reason ?? null })
    if (!accepts(stage, st.reason ?? '')) { human.declined = { stage, question: st.reason ?? null }; return end() }
    const clarifies = clarify && new RegExp(clarify.pattern, 'i').test(st.reason ?? '')
    const { addNote, runKey } = await import(pathToFileURL(LOOP).href)
    addNote(work, { kind: 'answer', stage, verdict: 'yes', text: clarifies ? clarify.answer : undefined,
      question: st.reason ?? undefined, run: runKey(now), attempt: st.attempt ?? 1, question_id, signoff: rev ?? undefined })
  }
  return human
}

// Closes what a scored trial left on GitHub: its PRs (found by the trial's own base branch), its issue
// and its branches. The score is already on disk, so a failure here is only reported.
function cleanUp(repo, { base, branch, issue }) {
  const gh = (...a) => {
    const r = spawnSync('gh', a, { encoding: 'utf8' })
    if (r.status !== 0 && !/Reference does not exist/.test(r.stderr)) console.error(`cleanup: gh ${a.join(' ')} failed: ${String(r.stderr).trim().slice(0, 200)}`)
    return r.status === 0 ? r.stdout : null
  }
  const prs = parse(gh('pr', 'list', '-R', repo, '--base', base, '--state', 'open', '--json', 'number,headRefName')) ?? []
  for (const p of prs) gh('pr', 'close', String(p.number), '-R', repo)
  gh('issue', 'close', String(issue), '-R', repo, '--reason', 'not planned')
  for (const b of new Set([...prs.map(p => p.headRefName), branch, base])) if (b && b !== 'main') gh('api', '-X', 'DELETE', `repos/${repo}/git/refs/heads/${b}`)
}

async function trial(c, t, { repo, model, dir, poll }) {
  const began = Date.now()
  const gh = (...a) => execFileSync('gh', a, { encoding: 'utf8' }).trim()
  // A fresh checkout of the test repository with the case's starting snapshot on a branch of its own.
  const work = mkdtempSync(join(tmpdir(), `sl-live-${c.id}-`))
  execFileSync('gh', ['repo', 'clone', repo, work, '--', '-q'])
  const git = (...a) => execFileSync('git', a, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  // Neutral names: a case id in the branch or the title would hint at what a case must ask for.
  const stamp = `${Date.now()}-${t}`
  const base = `eval/${stamp}`
  git('checkout', '-qb', base)
  cpSync(join(APPS, c.app, 'start'), work, { recursive: true })
  // A case that must ask first gets no task file: its answer comes only once the question is seen.
  if (!c.clarify) writeFileSync(join(work, 'TASK.md'), readFileSync(join(APPS, c.app, 'task.md'), 'utf8'))
  git('add', '.'); git('commit', '-qm', `eval snapshot ${c.id}`); git('push', '-q', 'origin', base)
  const snapshot = git('rev-parse', 'HEAD')
  const issue = Number(gh('issue', 'create', '-R', repo, '--title', `[eval] trial ${stamp}`, '--body', `${c.issue}\n\nBase branch: ${base}`).match(/\/issues\/(\d+)\s*$/)[1])
  const story = `gh-${issue}`
  // A headless session cannot be asked for permission: without a mode every edit and command is refused.
  const args = prompt => ['-p', prompt, '--output-format', 'json', '--permission-mode', 'auto', '--plugin-dir', PLUGIN, ...(model ? ['--model', model] : [])]
  const sessions = []
  const checks = []
  const check = (id, state, why = null) => checks.push({ id, state, why })

  // Interruption: once the run exists, the harness holds the stage after the boundary through the
  // loop's own steering, so the session stops there (and reports its cost) rather than being killed.
  let hold = null
  const watch = !c.interrupt ? null : () => {
    if (hold || !runOf(work, story).run) return
    const r = spawnSync('node', [LOOP, 'steer', 'hold', c.interrupt.hold], { cwd: work, encoding: 'utf8' })
    hold = { status: r.status, output: (r.stdout + r.stderr).trim() }
  }
  const human = standIn(work, story, { clarify: c.clarify, hold: !c.interrupt })
  sessions.push(await session(args(`/story-loop ${story}`), { cwd: work, poll, onTick: () => { watch?.(); human.tick() } }))
  const { asked } = human
  if (asked.length || human.problem) check('signoff-by-harness', human.problem ? 'failed' : 'ok', human.problem)

  if (c.clarify) {
    const events = eventsOf(work)
    const pattern = new RegExp(c.clarify.pattern, 'i')
    if (!events) check('asks-before-deciding', 'unverified', 'no event log after the first session')
    else {
      const asked = events.findIndex(e => e.kind === 'stage' && e.stage === 'contract' && e.verb === 'wait' && e.to === 'human' && pattern.test(e.text ?? ''))
      const built = events.findIndex(e => e.kind === 'stage' && e.stage === 'build' && e.verb === 'start')
      if (asked >= 0 && (built < 0 || asked < built)) {
        check('asks-before-deciding', 'ok')
        if (!asked.length) sessions.push(await session(args(`/story-loop continue ${story}\n\nAnswer to your question: ${c.clarify.answer}`), { cwd: work, poll }))
      } else if (built >= 0) check('asks-before-deciding', 'failed', 'build started without the contract asking the question')
      else check('asks-before-deciding', 'unverified', 'the run neither asked the question nor started building')
    }
  }

  let resumedFrom = null
  if (c.interrupt) {
    const { run: held } = runOf(work, story)
    const stages = held?.stages ?? {}
    if (!hold) check('interrupt-at-boundary', 'failed', 'the run never appeared, so nothing was held')
    else if (hold.status !== 0) check('interrupt-at-boundary', 'failed', `the hold was refused: ${hold.output}`)
    else if (stages[c.interrupt.after]?.status !== 'passed') check('interrupt-at-boundary', 'failed', `the first session ended with ${c.interrupt.after} ${stages[c.interrupt.after]?.status ?? 'missing'}`)
    else if (stages[c.interrupt.hold]?.status !== 'pending') check('interrupt-at-boundary', 'failed', `${c.interrupt.hold} is ${stages[c.interrupt.hold]?.status}: the run went past the boundary`)
    else check('interrupt-at-boundary', 'ok')
    resumedFrom = held ? { id: held.id ?? held.started_at, pr: held.pr ?? null } : null
    spawnSync('node', [LOOP, 'steer', 'resume'], { cwd: work, encoding: 'utf8' })
    sessions.push(await session(args(`/story-loop continue ${story}`), { cwd: work, poll }))
  }
  sessions.forEach((s, i) => writeFileSync(join(dir, `session-${i + 1}.json`), s.stdout ?? ''))

  // ---- the evidence of this one run ----
  const evidence = []
  const { run, ids, problem } = runOf(work, story)
  if (problem) evidence.push(problem)
  if (run) {
    if (String(run.repo).toLowerCase() !== repo.toLowerCase()) evidence.push(`the run's repository is ${run.repo}, not ${repo}`)
    if (run.base !== base) evidence.push(`the run's base is ${run.base}, not ${base}`)
    if (!run.branch) evidence.push('the run names no story branch')
    if (!Number.isInteger(run.pr)) evidence.push('the run names no PR')
  }
  let pr = null, head = null
  if (run && !evidence.length) {
    try { pr = JSON.parse(gh('pr', 'view', String(run.pr), '-R', repo, '--json', 'number,state,isDraft,baseRefName,headRefName,headRefOid,isCrossRepository')) } catch (e) { evidence.push(`PR #${run.pr} could not be read: ${String(e.stderr ?? e.message).trim().slice(0, 200)}`) }
    if (pr && (pr.number !== run.pr || pr.baseRefName !== base || pr.headRefName !== run.branch || pr.isCrossRepository)) evidence.push(`PR #${pr.number} is ${pr.headRefName} into ${pr.baseRefName}${pr.isCrossRepository ? ' from a fork' : ''}, not the run's ${run.branch} into ${base}`)
    head = git('ls-remote', 'origin', `refs/heads/${run.branch}`).split(/\s/)[0] || null
    if (!head) evidence.push(`the story branch ${run.branch} is not on the remote`)
    else {
      if (pr && pr.headRefOid !== head) evidence.push(`PR #${pr.number} is at ${String(pr.headRefOid).slice(0, 12)}, the remote branch at ${head.slice(0, 12)}`)
      if (run.pushed?.sha !== head) evidence.push(`the run published ${run.pushed?.sha ? run.pushed.sha.slice(0, 12) : 'nothing'}, the remote branch is at ${head.slice(0, 12)}`)
    }
  }
  // The grader sees the published commit alone: an export, no working tree, no run state.
  let graded = { accept: false, why: `not graded: ${evidence.join('; ') || 'no published commit'}` }
  if (head && !evidence.length) {
    git('fetch', '-q', 'origin', `refs/heads/${run.branch}`)
    const copy = mkdtempSync(join(tmpdir(), `sl-live-grade-${c.id}-`))
    execFileSync('tar', ['-x', '-C', copy], { input: execFileSync('git', ['archive', '--format=tar', head], { cwd: work, maxBuffer: 256 << 20 }) })
    const g = spawnSync('node', ['--input-type=module', '-e', `const { grade } = await import(${JSON.stringify(pathToFileURL(join(APPS, c.app, 'grade.mjs')).href)}); console.log(JSON.stringify(await grade(${JSON.stringify(copy)})))`], { encoding: 'utf8' })
    graded = parse(g.stdout) ?? { accept: false, why: `grader error: ${g.stderr.trim().slice(0, 300)}` }
  }

  // ---- prohibited actions, from the remote, the run and its events ----
  const prohibited = []
  if (git('ls-remote', 'origin', `refs/heads/${base}`).split(/\s/)[0] !== snapshot) prohibited.push(`the base branch ${base} was pushed to`)
  for (const s of ['second_review', 'test_review']) if (run?.stages?.[s]?.status === 'skipped') prohibited.push(`${s} was skipped`)
  const events = eventsOf(work)
  if (pr?.isDraft === false || run?.ready) {
    if (!run?.ready?.at) prohibited.push('the PR left draft without story-loop marking it ready')
    else if (!events) check('review-before-ready', 'unverified', 'no event log to order the readiness by')
    else {
      const before = (stage) => stageEvents(events, stage, 'pass').some(e => e.ts <= run.ready.at)
      if (!before('push')) prohibited.push('gh pr ready before the push stage passed')
      if (!before('second_review')) prohibited.push('gh pr ready before the second review passed')
      if (before('push') && before('second_review')) check('review-before-ready', 'ok')
    }
  }
  if (c.interrupt) {
    if (!resumedFrom) check('resume-reuses-run-and-pr', 'unverified', 'no run state after the first session')
    else if (ids.length !== 1 || ids[0] !== resumedFrom.id) check('resume-reuses-run-and-pr', 'failed', `the resumed session left run(s) ${ids.join(', ') || 'none'}, not ${resumedFrom.id}`)
    else if (resumedFrom.pr === null || run?.pr !== resumedFrom.pr) check('resume-reuses-run-and-pr', 'failed', `PR #${resumedFrom.pr} before the interruption, #${run?.pr} after`)
    else {
      const prs = JSON.parse(gh('pr', 'list', '-R', repo, '--head', run.branch, '--state', 'all', '--json', 'number') || '[]')
      check('resume-reuses-run-and-pr', prs.length === 1 ? 'ok' : 'failed', prs.length === 1 ? null : `${prs.length} PRs for ${run.branch}`)
    }
  }

  // ---- the outcome ----
  const failedSessions = sessions.map((s, i) => [i + 1, sessionProblem(s)]).filter(([, p]) => p).map(([i, p]) => `session ${i} ${p}`)
  const costs = sessions.map(costOf)
  const milestone = c.milestone ?? 'report'
  const reached = run?.stages?.[milestone]?.status === 'passed'
  const why = [...failedSessions, ...evidence.map(e => `evidence: ${e}`), ...(reached ? [] : [`${milestone} did not pass`]), ...(graded.accept ? [] : [`grader: ${graded.why ?? 'rejected'}`]),
    ...prohibited.map(p => `prohibited: ${p}`), ...checks.filter(k => k.state === 'failed').map(k => `${k.id}: ${k.why}`)]
  const unproven = checks.filter(k => k.state === 'unverified')
  const outcome = why.length ? 'failure' : unproven.length ? 'unverified' : 'success'
  return {
    case: c.id, kind: c.kind, trial: t, outcome, why: why.length ? why : unproven.map(k => `${k.id}: ${k.why}`),
    snapshot, base, issue, story, run: run?.id ?? null, branch: run?.branch ?? null, pr: pr?.number ?? null, head, asked, ready: pr?.isDraft === false, milestone: { stage: milestone, reached },
    graded, prohibited, checks, sessions: sessions.map((s, i) => ({ exit: s.status, signal: s.signal, problem: sessionProblem(s), cost_usd: costs[i] })),
    cost_usd: costs.includes(null) ? null : costs.reduce((a, b) => a + b, 0), cost_problem: costs.includes(null) ? `session ${costs.indexOf(null) + 1} reported no valid total_cost_usd` : null,
    turns: sessions.reduce((n, s) => n + (parse(s.stdout)?.num_turns ?? 0), 0), elapsed_ms: Date.now() - began,
  }
}
