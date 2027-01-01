// The ledger: one line per run, written whether or not diagnostics are on, kept
// across stories and shared by every worktree of the repository (parallel runs
// learn together). It is what the loop learns from: where runs went back, what
// reviewers found, what the tiers returned, what it cost in tokens, and the
// lessons the retro stage recorded.
// ponytail: one file per repository on this machine; a shared store only when several people run the loop.
import { readFileSync, appendFileSync, readdirSync, existsSync, mkdirSync, writeFileSync, renameSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// One ledger per repository, shared by its worktrees: under the git common dir, which
// every worktree of the repository resolves to. Outside git, the checkout's own file.
export const localLedgerFile = root => join(root, '.start-story', 'ledger.jsonl')
export function ledgerFile(root) {
  try {
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return join(resolve(root, common), 'story-loop', 'ledger.jsonl')
  } catch { return localLedgerFile(root) }
}
const VERSION = (() => {
  try { return JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '.claude-plugin', 'plugin.json'), 'utf8')).version } catch { return null }
})()

const count = (list, key) => list.reduce((acc, item) => { const k = key(item); acc[k] = (acc[k] ?? 0) + 1; return acc }, {})
const jsonl = file => {
  try { return readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } }) } catch { return [] }
}

// Every transcript of a session: its own file and whatever its subagents wrote next to it.
function transcriptFiles(path) {
  const out = existsSync(path) ? [path] : []
  const walk = dir => {
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.jsonl') && out.push(join(dir, e.name))
  }
  walk(String(path).replace(/\.jsonl$/, ''))
  return out
}

// Tokens by stage and model, from the transcripts the run's sessions wrote.
// A message belongs to the one stage that was open (started, not yet passed,
// skipped or sent back) when it was written; with no stage open, to the stage
// that ran last. While parallel stages overlap no row says which one spent it,
// so it goes under `parallel` (test review, verify and the second review together).
// The stage moves are the board feed's own events.
// `null` when no transcript is known.
export function usage(run, events) {
  const files = [...new Set((run.transcripts ?? []).flatMap(transcriptFiles))]
  if (!files.length) return null
  const moves = events.filter(e => e.kind === 'stage' && e.stage).map(e => [Date.parse(e.ts), e.verb, e.stage])
  const stageAt = ts => {
    const open = new Set()
    let last = 'setup'
    for (const [at, verb, id] of moves) {
      if (at > ts) break
      if (verb === 'start') { open.add(id); last = id } else if (verb === 'back') { open.clear() } else if (verb === 'pass' || verb === 'skip') open.delete(id)
    }
    return open.size > 1 ? 'parallel' : open.size ? [...open][0] : last
  }
  const from = Date.parse(run.started_at)
  const until = run.recorded_at ? Date.parse(run.recorded_at) : Infinity
  const seen = new Map() // one API message is written once per content block, with the same usage
  const top = new Set(run.transcripts ?? [])
  let first = null // the conductor's first call: what the session carries before the run adds anything
  for (const file of files) for (const row of jsonl(file)) {
    const u = row.message?.usage
    const ts = Date.parse(row.timestamp)
    if (row.type !== 'assistant' || !u || !(ts >= from) || (Number.isFinite(until) && ts > until)) continue
    seen.set(row.message.id ?? `${file}:${row.uuid}`, { ts, model: row.message.model ?? 'unknown', u })
    if (top.has(file) && (!first || ts < first.ts)) first = { ts, context: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) }
  }
  const by_stage = {}
  const by_model = {}
  const add = (bucket, key, u) => {
    const b = bucket[key] ??= { input: 0, cache_write: 0, cache_read: 0, output: 0 }
    b.input += u.input_tokens ?? 0; b.cache_write += u.cache_creation_input_tokens ?? 0
    b.cache_read += u.cache_read_input_tokens ?? 0; b.output += u.output_tokens ?? 0
  }
  for (const { ts, model, u } of seen.values()) { add(by_stage, stageAt(ts), u); add(by_model, model, u) }
  return { messages: seen.size, by_stage, by_model, first_context: first?.context ?? null }
}

// What slowed the run down without being a correction, counted from its feed: tool calls
// that failed, guard denials, refused loop.mjs commands. The hook and loop.mjs append one
// small `friction` event each (a program, a stage, a short redacted reason), diagnostics on or off.
export function frictionCounts(events) {
  const f = events.filter(e => e.kind === 'friction')
  const of = what => f.filter(e => e.what === what)
  return { tool_failed: of('tool').length, guard_denied: of('guard').length, refused: of('refused').length,
    by_stage: count(f, e => e.stage ?? 'none'), by_program: count(of('tool'), e => e.program ?? 'unknown') }
}

// The hard decisions a run was signed off with: the lane's `hard` list and the sign-off page's
// decisions (chose / over / why). The next contract's advisor reads them (`loop.mjs ledger --decisions`).
function decisionsOf(root, run) {
  let signed = []
  try { signed = JSON.parse(readFileSync(join(root, '.start-story', run.story, 'signoff.json'), 'utf8')).decisions ?? [] } catch { /* no page recorded */ }
  const hard = Array.isArray(run.lane?.hard) ? run.lane.hard : []
  return hard.length || signed.length ? { hard, signed: signed.map(d => { const proposed = run.signoff?.changed?.find(c => c.title === d.title)?.proposed; return { title: d.title, chose: d.chose, over: d.over, why: d.why, ...(proposed ? { proposed } : {}) } }) } : null
}

// Where a finding came from, for the hit rate by source: an angle reviewer's findings under their angle
// (sources <reviewer>/<angle>/<id>), whatever name the answers were recorded under ("angles" in 0.25.2).
const findingSource = f => {
  const [reviewer, angle] = String(f.sources?.[0] ?? '').split('/')
  return /^angles?\b|^angle-/.test(String(f.source ?? reviewer)) && angle ? `angle ${angle}` : f.source ?? 'unknown'
}
// What one run adds to the ledger. Counts only; no code, and no text beyond the lessons, the friction items, the cleanup entries and the hard decisions.
export function ledgerEntry(root, run, { ended = false, now = new Date().toISOString(), events = jsonl(join(root, '.start-story', 'events.jsonl')) } = {}) {
  const findings = run.findings ?? []
  const outcomes = Object.values(run.evidence?.mutants?.outcomes ?? {})
  const current = Object.keys(run.stages).find(id => !['passed', 'skipped'].includes(run.stages[id].status)) ?? null
  return {
    run: run.id ?? run.started_at, story: run.story, repo: run.repo ?? null, factory: VERSION, lane: run.lane?.lane ?? null,
    started_at: run.started_at, recorded_at: now, ended, ...(run.parked ? { parked: true } : {}), stage: current, pr: run.pr ?? null, pr_state: run.pr_state?.state ?? null,
    stages: Object.fromEntries(Object.entries(run.stages).map(([id, s]) => [id, { status: s.status, rounds: s.rounds ?? 0, attempt: s.attempt ?? 1 }])),
    backs: (run.history ?? []).filter(h => h.to).map(h => ({ from: h.from, to: h.to, reason: h.reason, human: /^human:/i.test(h.reason ?? '') })),
    findings: count(findings, f => `${findingSource(f)}:${f.verdict}`),
    tasks: count(run.tasks ?? [], t => `${t.tier ?? 'unknown'}:${t.returns ? 'returned' : 'first_time'}`),
    mutants: outcomes.length ? count(outcomes, o => o) : null,
    quality: run.evidence?.quality ? { flags: count(Object.values(run.evidence.quality.flags ?? {}), f => f.kind), size: run.evidence.quality.size } : null,
    checks: Array.isArray(run.checks) ? run.checks.length : null, reviewer: run.reviewer ?? null,
    lessons: run.lessons ?? [], catalog_gaps: run.catalog_gaps ?? [], usage: usage({ ...run, recorded_at: now }, events),
    durations: stageDurations(events), time: activeTime(events),
    cleanup: Array.isArray(run.cleanup) ? run.cleanup : null,
    decisions: decisionsOf(root, run),
    friction: { ...frictionCounts(events), items: Array.isArray(run.friction) ? run.friction.map(x => ({ id: x.id, what: x.what })) : null },
  }
}

export function appendLedger(root, run, opts) {
  const entry = ledgerEntry(root, run, opts)
  mkdirSync(dirname(ledgerFile(root)), { recursive: true })
  appendFileSync(ledgerFile(root), JSON.stringify(entry) + '\n')
  return entry
}

// The newest line of each run. Lines a checkout wrote before the ledger was shared
// (0.10 and earlier) are read first, so the shared file's newer lines win.
export function readLedger(root) {
  const byRun = new Map()
  const shared = ledgerFile(root), local = localLedgerFile(root)
  for (const file of shared === local ? [shared] : [local, shared])
    for (const entry of jsonl(file)) byRun.set(entry.run, entry)
  return [...byRun.values()]
}

const total = b => (b?.input ?? 0) + (b?.cache_write ?? 0) + (b?.cache_read ?? 0) + (b?.output ?? 0)
// `parallel` is test review, verify and the second review running together; `unknown` is its name before 0.24.
const VERIFICATION = ['quality', 'test_review', 'verify', 'second_review', 'copilot_review', 'fix_comments', 'review', 'parallel', 'unknown']

// Patterns whose check has landed, { [pattern]: { at, by } }, kept next to the ledger.
// A file that exists but cannot be read is an error, never "nothing handled".
export const handledFile = root => join(dirname(ledgerFile(root)), 'handled.json')
export function readHandled(root) {
  try { return JSON.parse(readFileSync(handledFile(root), 'utf8')) } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw new Error(`${handledFile(root)} cannot be read (${error.message}); fix or remove it`)
  }
}
export function markHandled(root, pattern, by, at = new Date().toISOString()) {
  const file = handledFile(root)
  const all = { ...readHandled(root), [pattern]: { at, by } }
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(`${file}.tmp`, JSON.stringify(all, null, 2) + '\n')
  renameSync(`${file}.tmp`, file)
  return all[pattern]
}

// The lessons of all runs, one line per pattern, most frequent first. The contract
// advisor reads these as known pitfalls (`loop.mjs ledger --lessons`). A handled
// pattern says where its check landed; a run started after that which still hit it
// shows the check did not hold.
export function lessons(entries, handled = {}) {
  const patterns = new Map()
  for (const e of entries) for (const l of e.lessons ?? []) {
    const p = patterns.get(l.pattern) ?? { runs: new Set(), checks: new Set(), proposal: null, hits: [] }
    p.runs.add(e.run); p.checks.add(l.check); p.proposal ??= l.proposal ?? null; p.hits.push(e)
    patterns.set(l.pattern, p)
  }
  const ranked = [...patterns].sort((a, b) => b[1].runs.size - a[1].runs.size)
  if (!ranked.length) return '  no lessons recorded yet'
  return ranked.flatMap(([pattern, p]) => {
    const out = [`  ${String(p.runs.size).padStart(2)}×  ${pattern}  [${[...p.checks].join(', ')}]${p.proposal ? `  → ${p.proposal}` : ''}`]
    const h = handled[pattern]
    if (!h) return out
    out.push(`       ✓ check landed ${String(h.at).slice(0, 10)} (${h.by})`)
    const after = [...new Set(p.hits.filter(e => e.started_at > h.at).map(e => e.story ?? e.run))]
    if (after.length) out.push(`       ⚠ came back after its check landed: ${after.join(', ')}`)
    return out
  }).join('\n')
}

// The hard decisions of earlier runs, newest first and capped: what a new plan should not
// contradict without saying so.
export function decisions(entries, max = 10) {
  const runs = entries.filter(e => e.decisions).sort((a, b) => String(b.started_at ?? '').localeCompare(String(a.started_at ?? ''))).slice(0, max)
  if (!runs.length) return '  no decisions recorded yet'
  return runs.flatMap(e => [`  ${e.story ?? e.run}${e.pr ? ` (PR #${e.pr})` : ''}, ${String(e.started_at ?? '').slice(0, 10)}:`,
    ...e.decisions.signed.map(d => `    - ${d.title}: chose ${d.chose} over ${d.over}, because ${d.why}${d.proposed ? ` (the plan first proposed ${d.proposed}; the human changed it at sign-off)` : ''}`),
    ...e.decisions.hard.filter(h => !e.decisions.signed.some(d => d.title === h)).map(h => `    - hard: ${h}`)]).join('\n')
}

// What the runs so far say, in the order it is worth acting on.
export function summary(entries, handled = {}) {
  if (!entries.length) return 'the ledger is empty: no run has ended or reached the retro stage in this checkout yet'
  const lines = [`${entries.length} run${entries.length === 1 ? '' : 's'} · factory versions: ${[...new Set(entries.map(e => e.factory ?? 'unknown'))].join(', ')}`]
  lines.push('', 'By factory version (each with its run count: one or two runs are not a trend):', ...versions(entries))
  lines.push('', 'By version, lane and outcome (like with like):', ...like(entries))
  lines.push('', 'Lessons by how many runs hit them (two or more: build the check now, it keeps recurring):', lessons(entries, handled))
  const gaps = Object.entries(count(entries.flatMap(e => [...new Set((e.catalog_gaps ?? []).map(g => g.toLowerCase()))]), g => g)).sort((a, b) => b[1] - a[1])
  if (gaps.length) lines.push('', 'Missing from the pattern catalog (two or more runs: write the entry in .devloops/patterns.json):', ...gaps.map(([g, n]) => `  ${String(n).padStart(2)}×  ${g}`))
  const backs = count(entries.flatMap(e => e.backs ?? []), b => `${b.from} → ${b.to}${b.human ? ' (human)' : ''}`)
  lines.push('', 'Sent back:', ...(Object.keys(backs).length ? Object.entries(backs).sort((a, b) => b[1] - a[1]).map(([k, n]) => `  ${String(n).padStart(2)}×  ${k}`) : ['  never']))
  const tiers = {}
  for (const e of entries) for (const [key, n] of Object.entries(e.tasks ?? {})) {
    const [tier, how] = key.split(':')
    const t = tiers[tier] ??= { first_time: 0, returned: 0 }
    t[how] = (t[how] ?? 0) + n
  }
  lines.push('', 'Tasks by tier (returned at least once / all); a tier that is returned often is a tier too low for that work:',
    ...(Object.keys(tiers).length ? Object.entries(tiers).map(([tier, t]) => `  ${tier.padEnd(8)} ${t.returned} / ${t.returned + t.first_time}`) : ['  none recorded']))
  // What each reviewer's findings led to: a source whose findings are rarely fixed costs a round of
  // triage per run for little. Duplicates are left out: their canonical finding answers for them.
  const sources = {}
  for (const e of entries) for (const [key, n] of Object.entries(e.findings ?? {})) {
    const at = key.lastIndexOf(':'), verdict = key.slice(at + 1)
    const source = key.slice(0, at).toLowerCase().replace(/[-_]+/g, ' ').replace(/^angle\s+/, 'angle ')
    if (verdict === 'duplicate') continue
    const t = sources[source] ??= { fixed: 0, all: 0 }
    t.all += n; if (verdict === 'fixed' || verdict === 'fix_requested') t.fixed += n
  }
  const ranked = Object.entries(sources).sort((a, b) => b[1].all - a[1].all)
  if (ranked.length) lines.push('', 'Findings fixed / found, by source (a source rarely fixed is noise to triage; tighten or drop it):',
    ...ranked.map(([source, t]) => `  ${source.padEnd(26)} ${String(t.fixed).padStart(3)} / ${String(t.all).padEnd(4)} ${t.all ? `${Math.round(100 * t.fixed / t.all)}%` : ''}`))
  // Friction: a program that keeps failing is a missing script, seed task or recipe entry, or a stale instruction.
  const withFriction = entries.filter(e => e.friction)
  if (withFriction.length) {
    const failed = withFriction.map(e => e.friction.tool_failed ?? 0)
    const programs = {}
    for (const e of withFriction) for (const [p, n] of Object.entries(e.friction.by_program ?? {})) { const t = programs[p] ??= { calls: 0, runs: 0 }; t.calls += n; t.runs++ }
    const top = Object.entries(programs).sort((a, b) => b[1].calls - a[1].calls).slice(0, 8)
    lines.push('', `Failed tool calls per run (${withFriction.length} run${withFriction.length === 1 ? '' : 's'} counted): ${failed.join(', ')}` +
      ` · guard denials ${withFriction.reduce((n, e) => n + (e.friction.guard_denied ?? 0), 0)} · refused loop.mjs commands ${withFriction.reduce((n, e) => n + (e.friction.refused ?? 0), 0)}`)
    if (top.length) lines.push('Programs that fail most (calls, runs):', ...top.map(([p, t]) => `  ${String(t.calls).padStart(3)}×  ${p}  (${t.runs} run${t.runs === 1 ? '' : 's'})`))
  }
  const withUsage = entries.filter(e => e.usage)
  if (withUsage.length) {
    const all = withUsage.reduce((n, e) => n + Object.values(e.usage.by_stage).reduce((m, b) => m + total(b), 0), 0)
    const verification = withUsage.reduce((n, e) => n + VERIFICATION.reduce((m, id) => m + total(e.usage.by_stage[id]), 0), 0)
    const without = entries.length - withUsage.length, kinds = kindsOf(withUsage)
    lines.push('', `Tokens (${withUsage.length} run${withUsage.length === 1 ? '' : 's'} with a transcript${without ? `, ${without} without` : ''}): ${Math.round(all / withUsage.length).toLocaleString('en')} per run, ` +
      `${all ? Math.round(100 * verification / all) : 0}% in the stages that check the work; per run: ${KINDS.map(([k, label]) => `${label} ${Math.round(kinds[k] / withUsage.length).toLocaleString('en')}`).join(' · ')}`)
    // Every call of the run pays for what the session started with: plugins, MCP tools, CLAUDE.md.
    const firsts = withUsage.map(e => e.usage.first_context).filter(Number.isFinite)
    if (firsts.length) {
      const median = firsts.sort((a, b) => a - b)[firsts.length >> 1]
      lines.push(`Context at the conductor's first call: ${Math.round(median / 1000)}k tokens (median)${median > 60_000 ? '; above 60k every call pays for it: switch off plugins and MCP servers the run does not use' : ''}`)
    }
  } else lines.push('', 'Tokens: no run recorded a transcript yet')
  return lines.join('\n')
}

// One line per story-loop version, oldest first: what a change to story-loop did to its numbers.
const per = (n, d) => d ? (n / d).toFixed(1) : '–'
// A sample count, and how many runs could not be counted: a run without data is unknown, never zero.
const of = (n, all) => `(median of ${n}${n < all ? `, ${all - n} unknown` : ''})`
const KINDS = [['input', 'fresh input'], ['cache_read', 'cache read'], ['cache_write', 'cache write'], ['output', 'output']]
const kindsOf = used => Object.fromEntries(KINDS.map(([k]) => [k, used.reduce((n, e) => n + Object.values(e.usage.by_stage).reduce((m, b) => m + (b?.[k] ?? 0), 0), 0)]))
const median = list => list.length ? [...list].sort((a, b) => a - b)[list.length >> 1] : null
const spent = e => Object.values(e.usage.by_stage).reduce((m, b) => m + total(b), 0)
export function versions(entries) {
  const by = new Map()
  for (const e of [...entries].sort((a, b) => String(a.started_at ?? '').localeCompare(String(b.started_at ?? '')))) {
    const v = e.factory ?? 'unknown'
    by.set(v, [...(by.get(v) ?? []), e])
  }
  return [...by].map(([v, runs]) => {
    const used = runs.filter(e => e.usage), counted = runs.filter(e => e.friction)
    const all = used.reduce((n, e) => n + spent(e), 0)
    const checking = used.reduce((n, e) => n + VERIFICATION.reduce((m, id) => m + total(e.usage.by_stage[id]), 0), 0)
    return `  ${v.padEnd(9)} ${String(runs.length).padStart(3)} run${runs.length === 1 ? ' ' : 's'} · ${per(runs.reduce((n, e) => n + (e.backs ?? []).length, 0), runs.length)} rounds back/run` +
      ` · ${used.length ? `${Math.round(median(used.map(spent)) / 1000).toLocaleString('en')}k tokens/run ${of(used.length, runs.length)}` : 'tokens –'}` +
      ` · ${all ? `${Math.round(100 * checking / all)}% checking` : 'checking –'}` +
      ` · ${per(counted.reduce((n, e) => n + (e.friction.tool_failed ?? 0), 0), counted.length)} failed tool calls/run${counted.length && counted.length < runs.length ? ` (of ${counted.length} counted)` : ''}`
  })
}

// Like with like: one line per version, lane and outcome (done: every stage passed or skipped;
// dropped: it ended before that), so a light run is never set against a heavy one, nor a dropped
// run against a finished one. Tokens split by kind, and working time apart from the human's waits.
export function like(entries) {
  const by = new Map()
  for (const e of [...entries].sort((a, b) => String(a.started_at ?? '').localeCompare(String(b.started_at ?? '')))) {
    const key = `${e.factory ?? 'unknown'} · ${e.lane ?? 'no lane'} · ${e.stage == null ? 'done' : e.parked ? 'parked' : 'dropped'}`
    by.set(key, [...(by.get(key) ?? []), e])
  }
  const width = Math.max(...[...by.keys()].map(k => k.length))
  return [...by].map(([key, runs]) => {
    const used = runs.filter(e => e.usage), timed = runs.filter(e => e.time)
    const kinds = kindsOf(used), sum = Object.values(kinds).reduce((a, b) => a + b, 0)
    const tokens = used.length ? `${Math.round(median(used.map(spent)) / 1000).toLocaleString('en')}k tokens/run ${of(used.length, runs.length)}: ` +
      KINDS.map(([k, label]) => `${label} ${sum ? `${Math.round(100 * kinds[k] / sum)}%` : '–'}`).join(' · ') : 'tokens unknown'
    const min = ms => Math.round(ms / 60_000)
    const time = timed.length ? `active ${min(median(timed.map(e => e.time.active_ms)))} min, human waits ${min(median(timed.map(e => e.time.human_wait_ms)))} min ${of(timed.length, runs.length)}` : 'time unknown'
    return `  ${key.padEnd(width)} ${String(runs.length).padStart(3)} run${runs.length === 1 ? ' ' : 's'} · ${per(runs.reduce((n, e) => n + (e.backs ?? []).length, 0), runs.length)} rounds back/run · ${tokens} · ${time}`
  })
}

// Working time of one run: the union of the spans in which some stage was open (as stageDurations
// counts them), so stages side by side count once. The human's waits are counted apart; a wait on
// Copilot or reviewers is neither, and a wait still open at the end has no length yet.
export function activeTime(events) {
  const open = new Map(), waits = new Map(), spans = []
  let human = 0
  for (const e of events) {
    if (e.kind !== 'stage' || !e.stage) continue
    const at = Date.parse(e.ts)
    if (!Number.isFinite(at)) continue
    if (waits.has(e.stage)) { human += Math.max(0, at - waits.get(e.stage)); waits.delete(e.stage) }
    const close = id => { if (open.has(id)) { spans.push([open.get(id), at]); open.delete(id) } }
    if (e.verb === 'start') open.set(e.stage, at)
    else if (e.verb === 'back') for (const id of [...open.keys()]) close(id)
    else close(e.stage)
    if (e.verb === 'wait' && e.to === 'human') waits.set(e.stage, at)
  }
  let active = 0, end = -Infinity
  for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) if (to > end) { active += to - Math.max(from, end); end = to }
  return { active_ms: active, human_wait_ms: human }
}

// Working time per stage in one run's feed: each start until that stage passes, is skipped,
// waits, blocks or the run goes back. { stage: ms }. Waiting on the human is not working time.
export function stageDurations(events) {
  const open = new Map(), out = {}
  const close = (id, at) => { if (open.has(id)) { out[id] = (out[id] ?? 0) + Math.max(0, at - open.get(id)); open.delete(id) } }
  for (const e of events) {
    if (e.kind !== 'stage' || !e.stage) continue
    const at = Date.parse(e.ts)
    if (!Number.isFinite(at)) continue
    if (e.verb === 'start') open.set(e.stage, at)
    else if (e.verb === 'back') for (const id of [...open.keys()]) close(id, at)
    else close(e.stage, at)
  }
  return out
}
// The median working time of each stage over earlier runs' feeds: what "usually" means on the board.
export function typicalDurations(feeds) {
  const by = {}
  for (const events of feeds) for (const [id, ms] of Object.entries(stageDurations(events))) (by[id] ??= []).push(ms)
  return Object.fromEntries(Object.entries(by).map(([id, list]) => [id, list.sort((a, b) => a - b)[list.length >> 1]]))
}
