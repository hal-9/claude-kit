#!/usr/bin/env node
// Mutation testing on the lines a story changed, with nothing to install.
//   node mutate.mjs --test '<command>' [--adapter node|jest|vitest|rspec|exit] [--base <the run's base>]
//                   [--max 25] [--timeout <s>] [--jobs 1] [--weight 1] [--budget <seconds>] [--link <path>]... [--explore] <file>...
// Runs in throwaway git worktrees of HEAD, so the checkout is never touched. For every
// changed line it applies one small break at a time (flip a comparison, move a boundary,
// swap and/or, ...), checks the mutant still parses, runs the test command and reads what
// the runner reported (adapters.mjs). Without --timeout (or a plan entry's "timeout"), a mutant
// run gets 3 times that command's slowest clean baseline, 30 to 300 s; baselines get 300 s.
//
// What counts as a kill. A failing run is a behavioural kill only when the runner's report
// attributes it to the code under test: an assertion failed, or a test body threw and the
// unmutated code, run again in the same slot right after, passes. A failed hook, a file that
// could not be loaded, no tests selected, a compile error, a timeout or a signal is never a
// kill on its own: setup and runtime failures count once a clean recheck passes (otherwise
// they are infra), collection and build failures are kept apart and never enter the score,
// and anything the report does not explain is inconclusive and blocks test review. The
// exit-code-only adapter (--adapter exit) has to be asked for; each of its failures is
// rechecked against clean code before it counts. A recheck narrows the doubt; it does not
// prove the absence of every flake.
//
// Identity and replacement. Each call claims its files as the test review's units: a newer
// call for a file replaces the earlier result for that file only, and while it runs (or if
// it fails) the gate is not satisfied. Calls on different files merge into one aggregate,
// in any completion order. --base must give the run's merge base (loop.mjs put base changes
// it); results name the command, adapter, tree, merge base and runtime they ran under.
//
// Capacity. The runnable mutants are known before any worktree is made: a call opens at most
// min(--jobs, runnable mutants) slots, and every call in every checkout of the repository
// draws its slots from one shared budget (STORY_LOOP_MUTATION_CAPACITY, default 4 units; a
// slot whose test runner starts its own workers takes --weight units). A call waits for its
// first slot (never holding part of one while it waits) and takes more only when free.
// Each slot proves the unmutated suite green in its own copy first, with TEST_ENV_NUMBER set
// per slot, so a test database named after it is never shared. --budget stops starting new
// mutants after that many seconds; what did not run is recorded as not run, and needs a
// decision before test review passes. --explore runs and prints but records nothing.
// Each copy gets the untracked paths the repo's .devloops lists (worktree.entries, linked or
// copied, as a parallel story's worktree does) and node_modules; --link adds more.
// ponytail: mutants are textual, one operator per line, at most --max per call (valid ones,
// spread over the changed lines). Swap in Stryker/mutant if a budget appears.
import { readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, cpSync, rmSync, readdirSync, realpathSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GRAPH, findRoot, load, emit, update, headTree, runKey, opStart, opUpdate, opEnd, diffBase, baseName, isTestFile, worktreeEntries } from './loop.mjs'
import { record, sanitizeOutput } from './diag.mjs'
import { acquire, tryAcquire, release } from './lease.mjs'
import { ADAPTERS, NODE_REPORTER, detectAdapter, parseReport, judge, settle, only, failFast, confirmKill } from './adapters.mjs'

const COMMON = [
  [/===/, '!=='], [/!==/, '==='], [/(?<![=!])==(?!=)/, '!='], [/!=(?!=)/, '=='],
  [/>=/, '>'], [/<=/, '<'], [/ > /, ' >= '], [/ < /, ' <= '],
  [/&&/, '||'], [/\|\|/, '&&'], [/\btrue\b/, 'false'], [/\bfalse\b/, 'true'],
  [/\b(\d+)\b/, (_, n) => String(Number(n) + 1)],
]
const RUBY = [
  [/\bif\b/, 'unless'], [/\bunless\b/, 'if'], [/\.present\?/, '.blank?'], [/\.blank\?/, '.present?'],
  [/\.any\?/, '.none?'], [/\.none\?/, '.any?'], [/\.empty\?/, '.any?'],
]
// Arithmetic: a price times a quantity had no mutant before.
const ARITHMETIC = [[/ \+ (?!=)/, ' - '], [/ - (?!=)/, ' + '], [/ \* (?!=)/, ' / '], [/ \/ (?!=)/, ' * ']]
// Conditional expressions (JS/TS): `||` and `&&` bind tighter than `?`, so the condition's start need
// not be found; forcing it each way asks for a test of each branch.
const TERNARY = [[/ \? /, ' || true ? '], [/ \? /, ' && false ? ']]
// Whole-line operators, the ones that matter most where a comparison is absent: a call whose effect
// no test checks (an authorization, a save, a send) is deleted, a returned value is replaced, an
// if condition is negated. Each returns the mutated line or null.
const balanced = text => { let depth = 0; for (const c of text) { depth += c === '(' ? 1 : c === ')' ? -1 : 0; if (depth < 0) return false } return depth === 0 }
// A declaration whose whole value is one regex literal has no operator to flip: the pattern itself is
// replaced, so a test needs a string it must match and one it must refuse.
const REGEX_CONSTANT = /^(\s*(?:export\s+)?(?:const|let|var)\s+[\w$]+\s*=\s*)\/(?!\*)(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[])+(\/[a-z]*\s*;?\s*)$/
const JS_LINE = [
  line => /^\s*(?:await\s+)?(?:this\.)?[\w$]+(?:\??\.[\w$]+)*\(.*\);?\s*$/.test(line) && !/^\s*(?:return|if|for|while|switch|catch|function|super)\b/.test(line) ? line.replace(/\S.*$/, '') : null,
  line => { const m = line.match(/^(\s*return\s+)(?!undefined\b|null\b)(.+?)(;?\s*)$/); return m && m[2] !== ';' ? `${m[1]}undefined${m[3]}` : null },
  line => { const m = line.match(/^(\s*(?:\}\s*else\s+)?if\s*)\((.+)\)(\s*\{?\s*)$/); return m && balanced(m[2]) ? `${m[1]}(!(${m[2]}))${m[3]}` : null },
  line => { const m = line.match(REGEX_CONSTANT); return m ? `${m[1]}/(?!)${m[2]}` : null },
  line => { const m = line.match(REGEX_CONSTANT); return m ? `${m[1]}/(?:)${m[2]}` : null },
]
const RUBY_KEYWORD = /^\s*(?:end|else|elsif|when|in|begin|rescue|ensure|return|def|class|module|if|unless|while|until|case|do|yield|super|private|protected|public|require\w*|include|extend|attr_\w+|then|raise|next|break)\b/
const RUBY_LINE = [
  line => /^\s*[a-z_@][\w.:@]*[!?]?(?:\(.*\)|\s+[^=\s].*)?\s*$/.test(line) && !RUBY_KEYWORD.test(line) && !/(?:^|[^=!<>])=(?![=~>])|\bdo\b(?:\s*\|.*\|)?\s*$|\{\s*(?:\|.*\|)?\s*$/.test(line) && /[!?(]|\s\S/.test(line.trim()) ? line.replace(/\S.*$/, 'nil') : null,
  line => { const m = line.match(/^(\s*return\s+)(?!nil\b)(\S.*?)\s*$/); return m ? `${m[1]}nil` : null },
]
const JS = [...COMMON, ...ARITHMETIC, ...TERNARY]
const OPERATORS = { '.rb': [...COMMON, ...RUBY, ...ARITHMETIC], '.js': JS, '.jsx': JS, '.ts': JS, '.tsx': JS, '.mjs': JS, '.cjs': JS }
const LINE_OPERATORS = { '.rb': RUBY_LINE, '.js': JS_LINE, '.jsx': JS_LINE, '.ts': JS_LINE, '.tsx': JS_LINE, '.mjs': JS_LINE, '.cjs': JS_LINE }
// How a mutant is checked to still be valid code. Types without one are run, and say so.
const SYNTAX = { '.js': ['node', '--check'], '.mjs': ['node', '--check'], '.cjs': ['node', '--check'], '.rb': ['ruby', '-c'] }
const TS_CHECKED = ['.ts', '.tsx', '.jsx']
export const mutable = file => Boolean(OPERATORS[extname(file)]) && !isTestFile(file)
export const mutantId = (file, line, to) => `${file}:${line}:${createHash('sha1').update(to).digest('hex').slice(0, 6)}`

// Is the mutated file still valid code? true / false, or null when nothing here can tell.
let typescript // the project's own compiler, looked up once
function parses(root, file, path) {
  const ext = extname(file)
  if (SYNTAX[ext]) {
    const check = spawnSync(SYNTAX[ext][0], [...SYNTAX[ext].slice(1), path], { stdio: 'ignore' })
    return check.error ? null : check.status === 0
  }
  if (!TS_CHECKED.includes(ext)) return null
  if (typescript === undefined) try { typescript = createRequire(join(root, file))('typescript') } catch { typescript = null }
  // TypeScript 7 (the native compiler) has no transpileModule API: then nothing here can check, and the mutant says so.
  if (typeof typescript?.transpileModule !== 'function') typescript = null
  if (!typescript) return null
  const out = typescript.transpileModule(readFileSync(path, 'utf8'), { fileName: file, reportDiagnostics: true, compilerOptions: { jsx: 'preserve', allowJs: true } })
  return !out.diagnostics.some(d => d.category === typescript.DiagnosticCategory.Error)
}
// Check a batch of Ruby probe files in one interpreter startup instead of spawning `ruby -c` per mutant.
// Returns a Map<path, boolean|null>; falls back to single-file parses() if batch invocation fails.
const RUBY_BATCH_CHECK = 'ARGV.each { |p| begin; RubyVM::InstructionSequence.compile_file(p); puts "1"; rescue SyntaxError; puts "0"; end }'
function checkRubyBatch(paths) {
  if (paths.length < 2) return null
  const r = spawnSync('ruby', ['-e', RUBY_BATCH_CHECK, ...paths], { encoding: 'utf8', maxBuffer: 4 << 20 })
  if (r.error || r.status !== 0) return null
  const lines = String(r.stdout ?? '').trim().split('\n')
  if (lines.length !== paths.length || !lines.every(l => l === '0' || l === '1')) return null
  return new Map(paths.map((p, i) => [p, lines[i] === '1']))
}
// 0..n-1 in an order whose every prefix is spread over the range: both ends, the middle, then the
// middles of the halves, and so on, down to every index.
export function spreadOrder(n) {
  if (n <= 0) return []
  const out = n > 1 ? [0, n - 1] : [0]
  const spans = [[0, n - 1]]
  while (spans.length) {
    const [a, b] = spans.shift()
    if (b - a < 2) continue
    const m = (a + b) >> 1
    out.push(m)
    spans.push([a, m], [m, b])
  }
  return out
}
const WORKTREE_PREFIX = 'story-loop-mut-'
// ponytail: a fixed ceiling; each slot is a worktree and a full test process.
const MAX_JOBS = 8
// A lane's mutation budget: { max, exts } where max is per call (Infinity: no cap) and
// exts the file types it mutates (null: every type). No run or no lane: the standard budget.
export function laneBudget(name) {
  const m = GRAPH.lanes[name]?.mutants ?? GRAPH.lanes.standard.mutants
  return { name: GRAPH.lanes[name] ? name : 'standard', max: m.max ?? Infinity, exts: m.exts ?? null }
}
const laneAllows = (lane, file) => !lane.exts || lane.exts.includes(extname(file))
// Disjoint execution runtimes for safe cross-tree mutation carryover:
// A change strictly inside one runtime (e.g. a pure JS/CSS edit) cannot affect kills in the other
// (e.g. non-Capybara Ruby RSpec unit/request specs), and vice versa. Any file outside both (shared
// config, YAML, .env, Docker, CI, unknown extension) invalidates BOTH runtimes so nothing is ever
// carried on doubt. Capybara/system specs and the exit adapter are never carried across trees.
const RUBY_ONLY = /\.(?:rb|rake|ru|erb|haml|slim|gemspec)$|(?:^|\/)(?:Gemfile(?:\.lock)?|\.rspec|\.ruby-version)$|^(?:db|spec)\//
const JS_ONLY = /\.(?:js|jsx|ts|tsx|mjs|cjs|css|scss|sass|less|svg|png|jpe?g|webp|gif)$|(?:^|\/)(?:package\.json|yarn\.lock|package-lock\.json|pnpm-lock\.yaml|bun\.lockb?|tsconfig(?:\.[^/]+)?\.json|(?:jest|vitest|eslint|stylelint|babel|webpack|vite)\.config\.[^/]+)$/
const DOC_ONLY = /\.(?:md|markdown|txt)$/i
const CAPYBARA = /(?:^|[\s/'"])(?:integration|spec\/(?:system|features))\b/
export function runtimeFor(adapter, command) {
  if (adapter === 'rspec') return CAPYBARA.test(String(command ?? '')) ? null : 'ruby'
  if (['jest', 'vitest', 'bun', 'node'].includes(adapter)) return 'js'
  return null
}
export function otherRuntimeOnly(runtime, changedFiles) {
  if (!runtime || !Array.isArray(changedFiles) || !changedFiles.length) return false
  if (runtime === 'ruby') return changedFiles.every(f => (JS_ONLY.test(f) || DOC_ONLY.test(f)) && !RUBY_ONLY.test(f))
  if (runtime === 'js') return changedFiles.every(f => (RUBY_ONLY.test(f) || DOC_ONLY.test(f)) && !JS_ONLY.test(f))
  return false
}
function identityMatches(priorIdentity, entry, file, runtimeInfo) {
  if (!priorIdentity || typeof priorIdentity !== 'object') return false
  for (const id of Object.values(priorIdentity)) {
    if (!id || typeof id !== 'object') continue
    if (id.runtime?.node !== runtimeInfo.node || id.runtime?.platform !== runtimeInfo.platform) continue
    if (Array.isArray(id.plan)) {
      if (id.plan.some(p => p.command === entry.test && p.adapter === entry.adapter && Array.isArray(p.files) && p.files.includes(file))) return true
    } else if (id.command === entry.test && id.adapter === entry.adapter && (!Array.isArray(id.files) || id.files.includes(file))) {
      return true
    }
  }
  return false
}
// Kills from earlier code are history when the same runtime changed (a changed caller, fixture or
// dependency can turn an earlier kill into a survivor). Kills carry across trees ONLY when every
// file changed between the prior tree and HEAD belongs strictly to a disjoint runtime (e.g. a JS
// edit carrying non-Capybara Ruby RSpec kills, or a Ruby edit carrying Jest/Vitest/Node JS kills)
// under the exact same merge base, lane, command, adapter and runtime.
export function carriedKills(run, { tree, base = null, lane = null, entries = null, diffFiles = null, runtime = { node: process.version, platform: `${process.platform}-${process.arch}` } } = {}) {
  const candidates = [run?.evidence?.mutants, ...(run?.history ?? []).map(h => h.evidence?.mutants).reverse()]
    .filter(m => m?.tree && m.tree !== tree && m.outcomes)
  if (!candidates.length) return { from: null, ids: new Set(), details: new Map(), holds: () => false, why: null }
  const ids = new Set()
  const details = new Map()
  let from = null
  if (Array.isArray(entries) && entries.length && typeof diffFiles === 'function') {
    const diffCache = new Map()
    const filesBetween = priorTree => {
      if (!diffCache.has(priorTree)) diffCache.set(priorTree, diffFiles(priorTree))
      return diffCache.get(priorTree)
    }
    const eligible = candidates.filter(m => (!base || (m.merge_base ?? m.base) === base) && (!lane || !m.lane || m.lane === lane))
    const fileOf = id => id.split(':').slice(0, -2).join(':')
    for (const entry of entries) {
      const rt = runtimeFor(entry.adapter, entry.test)
      if (!rt) continue
      for (const file of entry.files) {
        for (const prior of eligible) {
          if (!identityMatches(prior.identity, entry, file, runtime)) continue
          const changed = filesBetween(prior.tree)
          if (!otherRuntimeOnly(rt, changed)) continue
          let matched = false
          for (const [id, outcome] of Object.entries(prior.outcomes)) {
            if (outcome === 'killed' && fileOf(id) === file && !ids.has(id)) {
              ids.add(id)
              details.set(id, { from: prior.tree, kill_kind: prior.kill_kinds?.[id] ?? null, changed })
              from ??= prior.tree
              matched = true
            }
          }
          if (matched) break
        }
      }
    }
  }
  return {
    from, ids, details,
    holds: id => ids.has(id),
    why: ids.size ? null : 'kills on earlier code are history, not evidence for this code; every mutant runs',
  }
}
// What a mutant is in the results: where, what was changed, and nothing of the work copy.
const row = ({ id, file, line, from, to }) => ({ id, file, line, from, to })

// Blank out inline comments with spaces of the same length (skipping string literals so "https://"
// is not mistaken for a comment) so textual operators do not waste budget mutating trailing comments.
function maskCode(line, ext) {
  let out = '', quote = null
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quote) {
      if (c === '\\' && i + 1 < line.length) { out += c + line[i + 1]; i++; continue }
      if (c === quote) quote = null
      out += c
      continue
    }
    if (ext === '.rb' && c === '#') return out + ' '.repeat(line.length - i)
    if (ext !== '.rb' && c === '/' && line[i + 1] === '/') return out + ' '.repeat(line.length - i)
    const close = ext !== '.rb' && c === '/' && line[i + 1] === '*' ? line.indexOf('*/', i + 2) : -1
    if (close >= 0) { out += ' '.repeat(close + 2 - i); i = close + 1; continue }
    if (c === '"' || c === "'" || (ext !== '.rb' && c === '`')) quote = c
    out += c
  }
  return out
}

// Every single-operator variant of one source line.
export function mutantsFor(line, ext) {
  if (/^\s*(#|\/\/|\/\*(?!.*\*\/)|\*|$)/.test(line)) return []
  const masked = maskCode(line, ext)
  const out = []
  for (const [pattern, replacement] of OPERATORS[ext] ?? []) {
    const m = masked.match(pattern)
    if (!m) continue
    const before = line.slice(0, m.index), after = line.slice(m.index + m[0].length)
    const piece = line.slice(m.index, m.index + m[0].length).replace(pattern, replacement)
    const mutated = before + piece + after
    if (mutated !== line && !out.includes(mutated)) out.push(mutated)
  }
  for (const op of LINE_OPERATORS[ext] ?? []) {
    const mutated = op(line)
    if (mutated !== null && mutated !== line && !out.includes(mutated)) out.push(mutated)
  }
  return out
}

// Line numbers (1-based, in the new file) that a unified -U0 diff added or changed.
export function changedLines(diff) {
  const lines = []
  for (const [, start, count = '1'] of diff.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm))
    for (let i = 0; i < Number(count); i++) lines.push(Number(start) + i)
  return lines
}

// What one test run says about a valid mutant. Only a real test failure is a kill.
export function classify({ code, signal, timedOut, error }) {
  if (error) return 'infra'
  if (timedOut) return 'timeout'
  if (code === 0) return 'survived'
  if (code === 126 || code === 127) return 'infra' // the command itself could not run
  // Killed by a signal we did not send. Through a shell that arrives as 128 + the signal number.
  if (code === null || code > 128) return 'inconclusive'
  return 'killed'
}


// A mutant that hangs should cost a few suite runs, not the whole ceiling.
export const mutantLimit = baselineMs => Math.min(300, Math.max(30, Math.ceil(3 * baselineMs / 1000)))

// The shared mutation budget, in units, across every mutate call in every checkout of the repository.
export const capacity = () => {
  const n = Number(process.env.STORY_LOOP_MUTATION_CAPACITY ?? GRAPH.mutation?.capacity ?? 4)
  return Number.isInteger(n) && n > 0 ? n : 4
}

// The slots of this call, each a disposable worktree with at most one test run: { worktree, child }.
let active = null // { root, slots } for the signal handlers
function releaseSlot(root, slot) {
  if (slot.n !== undefined) release(root, 'test-env', slot.n)
  for (const u of slot.units ?? []) release(root, 'mutation-capacity', u)
}
function cleanup() {
  if (!active) return
  for (const slot of active.slots) {
    try { if (slot.child?.pid) process.kill(-slot.child.pid, 'SIGKILL') } catch {}
    if (slot.worktree) {
      try { execFileSync('git', ['worktree', 'remove', '--force', slot.worktree], { cwd: active.root, stdio: 'ignore' }) } catch {}
      rmSync(slot.worktree, { recursive: true, force: true })
    }
    if (slot.reports) rmSync(slot.reports, { recursive: true, force: true })
    releaseSlot(active.root, slot)
  }
  active = null
}
// What a slot's test command sees: its number, and TEST_ENV_NUMBER in the parallel_tests
// convention ("" for the first, "2", "3", … after it), so a repo whose test database is
// named after it gives every slot its own database.
export const slotEnv = n => ({ STORY_LOOP_SLOT: String(n), TEST_ENV_NUMBER: n === 1 ? '' : String(n) })
// The run this call works for, fixed before the first test runs: { runRoot, ctx, base, tree, results }.
// null when no run was active at the start; such a call never attaches itself to a run that appears later.
let live = null
// What this call found, kept next to the run it was started for, also when it ends early
// (a failing baseline, a signal): an interrupted call is a fact about the run, not nothing.
function keepLog(status, extra = {}) {
  if (!live) return null
  const dir = join(live.runRoot, '.start-story', live.ctx.story)
  const file = join(dir, `mutants-${Date.now()}-${live.ctx.op}.json`)
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, JSON.stringify({ status, op: live.ctx.op, run: live.ctx.run, attempt: live.ctx.attempt, base: live.base, tree: live.tree, identity: live.identity, ...extra }, null, 2) + '\n')
  } catch { return null }
  return file
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => {
  if (live) {
    const log = keepLog('interrupted', { signal: sig, results: live.results })
    opEnd(live.runRoot, live.ctx, 'interrupted', `${sig} after ${live.results.length} mutants; partial outcomes are in ${log ?? 'no file (it could not be written)'} and are not evidence`)
  }
  cleanup()
  process.exit(128 + ({ SIGINT: 2, SIGTERM: 15, SIGHUP: 1 })[sig])
})

// Worktrees left by a run that was killed hard (SIGKILL) are removed on the next run.
function pruneAbandoned(root) {
  const removed = []
  for (const name of readdirSync(tmpdir()).filter(n => n.startsWith(WORKTREE_PREFIX))) {
    const pid = Number(name.slice(WORKTREE_PREFIX.length).split('-')[0])
    let alive = true
    try { process.kill(pid, 0) } catch (error) { alive = error.code !== 'ESRCH' }
    if (!alive) { rmSync(join(tmpdir(), name), { recursive: true, force: true }); removed.push(name) }
  }
  try { execFileSync('git', ['worktree', 'prune'], { cwd: root, stdio: 'ignore' }) } catch {}
  return removed
}

// Output is kept whole while it runs (bounded), and sanitized before it is cut or stored.
const RAW_LIMIT = 1 << 20
function runTests(command, slot, seconds, stats, extraEnv = {}) {
  const report = join(slot.reports, `report-${++slot.runs}.json`)
  rmSync(report, { force: true })
  stats.running++; stats.peak = Math.max(stats.peak, stats.running)
  return new Promise(done => {
    let out = '', timedOut = false
    // NODE_TEST_CONTEXT is node:test's own marker for its child processes; inherited, it would turn the
    // project's `node --test` into a child that reports to us instead of to its reporter.
    const { NODE_TEST_CONTEXT, ...env } = process.env
    const child = spawn(command, { shell: true, cwd: slot.worktree, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...env, ...extraEnv, ...slotEnv(slot.n), STORY_LOOP_REPORT: report, STORY_LOOP_NODE_REPORTER: NODE_REPORTER } })
    slot.child = child
    const keep = chunk => { out = (out + chunk).slice(-RAW_LIMIT) }
    child.stdout.on('data', keep); child.stderr.on('data', keep)
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGKILL') } catch {} }, seconds * 1000)
    const finish = result => { stats.running--; slot.child = null; done({ ...result, seconds, out: sanitizeOutput(out, 4000), report }) }
    child.on('error', error => { clearTimeout(timer); finish({ error }) })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      try { process.kill(-child.pid, 'SIGKILL') } catch {} // stragglers of the group
      finish({ code, signal, timedOut })
    })
  })
}
// The structured report a run wrote, or null when it is missing or unreadable.
function readReport(adapter, file) {
  if (adapter === 'exit') return null
  try { return parseReport(adapter, readFileSync(file, 'utf8')) } catch { return null }
}
// Unmutated code is healthy in a slot when it exits 0 and, with a report, ran tests and failed none.
// The tests a run reports as failed, for a message: "name (kind); …", or '' with no readable report.
function failedTests(adapter, exec, limit = 5) {
  const failed = readReport(adapter, exec.report)?.failures ?? []
  return failed.slice(0, limit).map(f => `${f.name} (${f.kind})`).join('; ') + (failed.length > limit ? `; and ${failed.length - limit} more` : '')
}
function healthy(adapter, exec) {
  if (exec.error || exec.timedOut || exec.code !== 0) return false
  if (adapter === 'exit') return true
  const r = readReport(adapter, exec.report)
  return Boolean(r && r.tests > 0 && !r.failures.length)
}

// Leases a slot's share of the budget: `weight` capacity units and one test-env number, all or nothing.
function leaseSlot(root, weight) {
  const units = []
  for (let i = 0; i < weight; i++) {
    const u = tryAcquire(root, 'mutation-capacity', { pid: process.pid }, { max: capacity() })
    if (u === null) { units.forEach(n => release(root, 'mutation-capacity', n)); return null }
    units.push(u)
  }
  return { units, n: acquire(root, 'test-env', { pid: process.pid }) }
}
const pause = ms => new Promise(r => setTimeout(r, ms))

async function main(argv) {
  const opt = { jobs: 1, weight: 1, files: [], link: [] }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--link') opt.link.push(argv[++i])
    else if (argv[i] === '--explore') opt.explore = true
    else if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[++i]
    else opt.files.push(argv[i])
  }
  // Wall time and the budget include preparation (syntax checks), not only the test runs.
  const began = Date.now()
  if (!opt.plan && (!opt.test || !opt.files.length)) throw new Error("usage: mutate.mjs --test '<command>' [--adapter node|jest|vitest|rspec|exit] [--base ref] [--max n] [--timeout s] [--jobs n] [--weight n] [--budget s] [--link path] [--explore] <file>... | --plan <plan.json> [--jobs n] [--weight n] [--budget s] [--base ref] [--link path] [--explore]")
  for (const name of ['max', 'timeout', 'jobs', 'weight', 'budget'])
    if (opt[name] !== undefined && !(Number.isFinite(Number(opt[name])) && Number(opt[name]) > 0)) throw new Error(`--${name} needs a positive number, got "${opt[name]}"`)
  if (!Number.isInteger(Number(opt.jobs)) || Number(opt.jobs) > MAX_JOBS) throw new Error(`--jobs takes a whole number from 1 to ${MAX_JOBS}, got "${opt.jobs}"`)
  const timeoutGiven = opt.timeout !== undefined
  opt.timeout ??= 300
  const weight = Number(opt.weight)
  if (!Number.isInteger(weight) || weight > capacity()) throw new Error(`--weight takes a whole number from 1 to the shared capacity ${capacity()}, got "${opt.weight}"`)
  // Build normalized plan entries: one entry for plain CLI mode, or N entries from --plan <json>.
  // Every entry keeps its own test command, adapter, per-entry cap and files, while sharing one pool
  // of disposable worktrees and deduplicating per-slot baselines across entries with the same command.
  let rawEntries
  if (opt.plan) {
    let parsed
    try { parsed = JSON.parse(readFileSync(resolve(opt.plan), 'utf8')) } catch (e) { fail(`cannot read --plan at ${opt.plan} (${e.message})`) }
    if (!Array.isArray(parsed) || !parsed.length) fail('--plan must be a non-empty JSON array of { "test": "<cmd>", "files": ["<file>", …] }')
    rawEntries = parsed.map((e, idx) => {
      if (!e || typeof e !== 'object' || typeof e.test !== 'string' || !e.test.trim() || !Array.isArray(e.files) || !e.files.length)
        fail(`--plan entry ${idx + 1} needs "test" (string) and non-empty "files" (array)`)
      for (const n of ['max', 'timeout'])
        if (e[n] !== undefined && !(Number.isFinite(Number(e[n])) && Number(e[n]) > 0)) fail(`--plan entry ${idx + 1}: ${n} needs a positive number`)
      return { test: e.test, files: e.files.map(String), adapter: e.adapter ?? opt.adapter, max: e.max ?? opt.max, timeout: Number(e.timeout ?? opt.timeout), timeoutGiven: timeoutGiven || e.timeout !== undefined }
    })
  } else {
    rawEntries = [{ test: opt.test, files: opt.files, adapter: opt.adapter, max: opt.max, timeout: Number(opt.timeout), timeoutGiven }]
  }
  const entries = rawEntries.map(e => {
    const adapter = e.adapter ?? detectAdapter(e.test) ??
      fail(`say how to read this test command's results: --adapter ${ADAPTERS.join('|')}. A structured adapter needs the command to write its report to $STORY_LOOP_REPORT (see adapters.mjs); --adapter exit uses the exit code alone and rechecks every failure against clean code`)
    ADAPTERS.includes(adapter) || fail(`--adapter is one of ${ADAPTERS.join(', ')}`)
    return { ...e, adapter, key: `${adapter}\0${e.test}`, fastTest: failFast(adapter, e.test) }
  })
  const allRequestedFiles = [...new Set(entries.flatMap(e => e.files))]
  const primaryAdapter = entries.length === 1 ? entries[0].adapter : [...new Set(entries.map(e => e.adapter))].join('+')
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  for (const file of allRequestedFiles)
    if (git('status', '--porcelain', '--', file).trim()) throw new Error(`${file} has uncommitted changes; commit first, mutants are judged on committed code`)
  const tree = headTree(root)
  // What every copy gets of the checkout's untracked files: .devloops worktree.entries, node_modules, --link.
  const provision = [...worktreeEntries(root), { path: 'node_modules', mode: 'link' }, ...opt.link.map(path => ({ path, mode: 'link' }))]
    .filter((e, i, all) => all.findIndex(x => x.path === e.path) === i)
  const missing = new Set()
  // Whose evidence this will be is settled now, before any test runs, and never again.
  const runRoot = opt.explore ? null : findRoot(root)
  const runNow = runRoot ? load(runRoot) : null
  // Who this call works for, captured once: preparation below takes time, and the claim checks it is still so.
  const startedFor = runNow ? { run: runKey(runNow), story: runNow.story, attempt: runNow.stages.test_review?.attempt ?? 1 } : null
  // Inside a run the diff is taken against the run's base; a --base that gives another merge base is other evidence.
  const gitq = (...args) => git(...args).trim()
  const runBase = runNow?.base ? diffBase(gitq, runNow.base) : null
  const base = gitq('merge-base', opt.base ?? runBase ?? 'origin/main', 'HEAD')
  if (runBase && opt.base && base !== gitq('merge-base', runBase, 'HEAD'))
    fail(`--base ${opt.base} gives another diff than the run's base ${runNow.base}; test review decides against the run's base. Change it with loop.mjs put base <branch>, or look without recording: --explore`)
  // The lane the human signed off sets how much mutation the story gets: how many
  // mutants per call and which kinds of files. --max overrides the
  // count; every mutant it leaves out still needs a recorded reason before the gate passes.
  const laneName = runNow?.lane?.lane ?? null
  const lane = laneBudget(laneName)
  // Cross-runtime carryover: carries earlier kills ONLY when every file changed between the prior
  // tree and HEAD is strictly inside a disjoint runtime (e.g. JS-only edit carrying non-Capybara Ruby kills).
  const diffFiles = priorTree => {
    try { return git('-c', 'core.quotePath=false', 'diff', '--name-only', priorTree, tree).split('\n').filter(Boolean) } catch { return null }
  }
  const carry = carriedKills(runNow, { tree, base, lane: lane.name, entries, diffFiles })
  for (const e of entries) e.max = e.max !== undefined ? Number(e.max) : lane.max
  const identity = entries.length === 1
    ? { command: entries[0].test, adapter: entries[0].adapter, files: entries[0].files, tree, merge_base: base, base_name: runNow?.base ? baseName(runNow.base) : opt.base ?? 'origin/main',
        runtime: { node: process.version, platform: `${process.platform}-${process.arch}` }, links: provision.map(e => `${e.path} (${e.mode})`), timeout_s: entries[0].timeout }
    : { plan: entries.map(e => ({ command: e.test, adapter: e.adapter, files: e.files, max: e.max, timeout_s: e.timeout })), adapter: primaryAdapter, tree, merge_base: base, base_name: runNow?.base ? baseName(runNow.base) : opt.base ?? 'origin/main',
        runtime: { node: process.version, platform: `${process.platform}-${process.arch}` }, links: provision.map(e => `${e.path} (${e.mode})`) }

  // Scope: every changed file this runner can mutate. Changed files it cannot are named, not hidden.
  const changed = git('diff', '--name-only', '--diff-filter=AMR', '-z', base, 'HEAD').split('\0').filter(Boolean)
  const scope = changed.filter(f => mutable(f) && laneAllows(lane, f))
  // Mutable, but not in this lane's share: recorded as such, never silently missing.
  const laneSkipped = changed.filter(f => mutable(f) && !laneAllows(lane, f))
  const outside = changed.filter(f => !mutable(f) && !isTestFile(f))
  const covered = []
  const unsupported = []
  // The queue, in a stable order, with each entry's --max decided before any worktree or test exists.
  const queue = []
  const entryRanges = []
  for (const entry of entries) {
    const startIdx = queue.length
    for (const file of entry.files) {
      const ext = extname(file)
      if (!mutable(file)) { unsupported.push(file); console.log(`skip ${file} (test file or unsupported type)`); continue }
      if (!laneAllows(lane, file)) { console.log(`skip ${file} (the ${lane.name} lane mutates ${lane.exts.join(' ')} only)`); continue }
      // A symlink in the tree would write through into the real checkout (checked again in each copy).
      if (git('ls-files', '-s', '--', file).startsWith('120000')) { unsupported.push(file); console.log(`skip ${file} (it resolves outside the disposable copy; mutating it would change the real file)`); continue }
      let text
      try { text = git('show', `HEAD:${file}`) } catch { unsupported.push(file); console.log(`skip ${file} (not in HEAD)`); continue }
      if (!covered.includes(file)) covered.push(file)
      const lines = text.split('\n')
      for (const n of changedLines(git('diff', '-U0', base, 'HEAD', '--', file)))
        for (const mutated of mutantsFor(lines[n - 1] ?? '', ext))
          queue.push({ id: mutantId(file, n, mutated.trim()), file, line: n, from: lines[n - 1].trim(), to: mutated.trim(), ext, lines, mutated, entry })
    }
    entryRanges.push({ entry, start: startIdx, end: queue.length })
  }
  const outcomes = new Array(queue.length)
  const results = []
  // The files this call answers for are its units, claimed now, before the slow syntax checks: a newer call
  // for one of them replaces it, and a round back meanwhile makes this call stale instead of adopting the new attempt.
  if (runRoot) {
    const ctx = opStart(runRoot, 'mutate', 'test_review', { files: allRequestedFiles, test: entries.length === 1 ? entries[0].test : `plan(${entries.length})`, adapter: primaryAdapter, requested_base: opt.base ?? null, merge_base: base, max: entries.length === 1 ? entries[0].max : undefined, timeout_s: Number(opt.timeout) }, covered, startedFor)
    live = { runRoot, ctx, base, tree, results, identity }
  }
  const budgetEnds = opt.budget ? began + Number(opt.budget) * 1000 : Infinity
  // The cap follows the diff, per entry. It is spent on mutants that parse (one that does not was never
  // going to run a test, and the next candidate takes its place), and spread over the changed lines: one
  // mutant for every line before any line gets a second, and within each round over the whole diff
  // (every file and hunk, its beginning, middle and end before what lies between), so a cap reached
  // in a long diff still samples all of it, not its top. Deterministic: the same diff, the same sample.
  const runnable = []
  const scratch = mkdtempSync(join(tmpdir(), 'story-loop-syntax-'))
  try {
    let probeSeq = 0
    for (const { entry, start, end } of entryRanges) {
      const seen = new Map()
      const rounds = []
      for (let i = start; i < end; i++) {
        const m = queue[i]
        const key = `${m.file}:${m.line}`, n = seen.get(key) ?? 0
        seen.set(key, n + 1); (rounds[n] ??= []).push(i)
      }
      const spread = rounds.flatMap(round => spreadOrder(round.length).map(k => round[k]))
      // Batch-check Ruby candidates up front (one Ruby startup instead of spawning `ruby -c` per mutant).
      const rubyIdxs = spread.filter(i => queue[i].ext === '.rb')
      const rubyLimit = Number.isFinite(entry.max) ? Math.min(rubyIdxs.length, Math.max(entry.max * 2, 32)) : rubyIdxs.length
      const rubyProbes = rubyIdxs.slice(0, rubyLimit).map(i => {
        const m = queue[i], probe = join(scratch, `rb-${++probeSeq}.rb`)
        writeFileSync(probe, m.lines.with(m.line - 1, m.mutated).join('\n'))
        return [i, probe]
      })
      const rubyResults = checkRubyBatch(rubyProbes.map(([, p]) => p))
      const rubyValid = new Map(rubyResults ? rubyProbes.map(([i, p]) => [i, rubyResults.get(p)]) : [])
      let kept = 0
      for (const i of spread) {
        if (kept >= entry.max) break
        const m = queue[i]
        if (rubyValid.has(i)) m.valid = rubyValid.get(i)
        else {
          const probe = join(scratch, `mutant-${++probeSeq}${m.ext}`)
          writeFileSync(probe, m.lines.with(m.line - 1, m.mutated).join('\n'))
          m.valid = parses(root, m.file, probe)
        }
        if (m.valid === false) outcomes[i] = { ...row(m), outcome: 'invalid' }
        else { runnable.push(i); kept++ }
      }
      for (let i = start; i < end; i++) if (!outcomes[i] && !runnable.includes(i)) outcomes[i] = { ...row(queue[i]), outcome: 'skipped', why: `over --max ${entry.max}` }
    }
  } finally { rmSync(scratch, { recursive: true, force: true }) }
  runnable.sort((a, b) => a - b)
  const carriedIds = []
  for (const i of runnable) {
    const m = queue[i]
    if (!carry.holds(m.id)) continue
    const d = carry.details.get(m.id)
    outcomes[i] = { ...row(m), outcome: 'killed', carried: true, ...(d?.kill_kind ? { kill_kind: d.kill_kind } : {}) }
    carriedIds.push(m.id)
  }
  if (carriedIds.length) console.log(`carried ${carriedIds.length} killed mutant${carriedIds.length === 1 ? '' : 's'} from ${carry.from?.slice(0, 8)} (only other-runtime files changed)`)
  else if (carry.why) console.log(`nothing taken over from the earlier results: ${carry.why}`)

  const note = (kind, fields) => { if (live) record(live.runRoot, kind, fields) }
  const stats = { baselines: 0, rechecks: 0, mutants: 0, narrowed: 0, narrow_misses: 0, running: 0, peak: 0, slots: 0, waited_ms: 0, began }

  const abandoned = pruneAbandoned(root)
  if (abandoned.length) note('mutate.abandoned', { removed: abandoned })
  // Slots: no more than there are uncarried mutants to run, drawn from the shared budget.
  const want = Math.min(Number(opt.jobs), runnable.filter(i => !outcomes[i]).length)
  const stamp = `${process.pid}-${Date.now()}`
  active = { root, slots: [] }
  try {
    while (want && !active.slots.length) {
      const got = leaseSlot(root, weight)
      if (got) { active.slots.push(got); break }
      if (Date.now() > budgetEnds) break
      if (!stats.waited_ms) console.log(`waiting for mutation capacity (${capacity()} units shared by every mutate call in this repository)`)
      await pause(200); stats.waited_ms += 200
    }
    while (active.slots.length && active.slots.length < want) { const got = leaseSlot(root, weight); if (!got) break; active.slots.push(got) }
    for (const slot of active.slots) {
      slot.worktree = join(tmpdir(), `${WORKTREE_PREFIX}${stamp}-${slot.n}`)
      git('worktree', 'add', '--detach', '--quiet', slot.worktree, 'HEAD')
      Object.assign(slot, { inside: realpathSync(slot.worktree) + sep, child: null, runs: 0, reports: join(tmpdir(), `${WORKTREE_PREFIX}${stamp}-${slot.n}-reports`) })
      mkdirSync(slot.reports, { recursive: true })
      for (const { path, mode } of provision) {
        const from = resolve(root, path), to = join(slot.worktree, path)
        if (!existsSync(from)) { missing.add(path); continue }
        if (existsSync(to)) continue
        mkdirSync(dirname(to), { recursive: true })
        mode === 'copy' ? cpSync(from, to, { recursive: true }) : symlinkSync(from, to)
      }
    }
    const slots = active.slots
    stats.slots = slots.length
    note('mutate.capacity', { capacity: capacity(), weight, wanted: want, slots: slots.length, waited_ms: stats.waited_ms })

    // A copy whose path resolves outside itself would write through into the real checkout.
    for (const file of [...covered]) if (slots.some(slot => !realpathSync(join(slot.worktree, file)).startsWith(slot.inside))) {
      covered.splice(covered.indexOf(file), 1); unsupported.push(file)
      console.log(`skip ${file} (it resolves outside the disposable copy; mutating it would change the real file)`)
      queue.forEach((m, i) => { if (m.file === file) outcomes[i] = { ...row(m), outcome: 'skipped', why: 'resolves outside the disposable copy' } })
    }
    const todo = runnable.filter(i => !outcomes[i])
    const limits = new Map() // mutant run limit per command, not per entry: entries share a baseline

    if (slots.length) {
      // Every slot that will run a test command proves on unmutated code that it runs green on its own
      // and next to the others: a slot that fails here would turn its failures into fake kills.
      // Entries that share the exact same test command share one baseline per slot, and a command with
      // fewer mutants than slots only baselines (and runs on) that many slots.
      const distinct = []
      const cmdCounts = new Map()
      for (const i of todo) {
        const e = queue[i].entry
        const { key } = e
        if (!cmdCounts.has(key)) distinct.push({ key, entry: e })
        cmdCounts.set(key, (cmdCounts.get(key) ?? 0) + 1)
      }
      for (const slot of slots) slot.allowed = new Set()
      for (const { key, entry: e } of distinct) {
        const activeSlots = slots.slice(0, Math.min(slots.length, cmdCounts.get(key)))
        note('mutate.baseline', { outcome: 'started', jobs: activeSlots.length, command: e.test })
        const began = Date.now()
        const baselines = await Promise.all(activeSlots.map(slot => { stats.baselines++; return runTests(e.test, slot, e.timeout, stats) }))
        const elapsed = Date.now() - began
        limits.set(key, mutantLimit(elapsed))
        const bad = baselines.findIndex(b => !healthy(e.adapter, b))
        const baseline = baselines[bad] ?? baselines[0]
        const how = bad < 0 ? 'ok' : baseline.error || [126, 127].includes(baseline.code) ? 'infra' : baseline.timedOut ? 'timeout'
          : baseline.code === 0 ? 'no readable report or no tests' : 'failed'
        note('mutate.baseline', { outcome: how, jobs: activeSlots.length, slot: bad < 0 ? null : bad + 1, code: baseline.code ?? null, signal: baseline.signal ?? null, timed_out: Boolean(baseline.timedOut), elapsed_ms: elapsed })
        if (bad >= 0) {
          const failures = (readReport(e.adapter, baseline.report)?.failures ?? []).map(({ name, kind }) => ({ name, kind }))
          const log = keepLog('baseline_failed', { outcome: how, jobs: activeSlots.length, slot: bad + 1, code: baseline.code ?? null, signal: baseline.signal ?? null, failures, missing: [...missing], output: baseline.out })
          if (live) opEnd(live.runRoot, live.ctx, 'baseline_failed', `the unmutated baseline did not pass (${how}${activeSlots.length > 1 ? ` in slot ${bad + 1} of ${activeSlots.length}` : ''}); see ${log}`)
          live = null
          const parallel = activeSlots.length > 1 ? ` With --jobs ${activeSlots.length} the slots run at the same time: if they share a test database or a port, run again with --jobs 1.` : ''
          const reportHint = how === 'no readable report or no tests' ? ` The ${e.adapter} adapter reads the report the command writes to $STORY_LOOP_REPORT; make the command write it.` : ''
          // A test that is slow on clean code fails under load too, and turns mutant after mutant into infra: name it.
          const slow = failures.filter(f => f.kind === 'timeout').map(f => f.name)
          const named = slow.length ? ` ${slow.length === 1 ? 'A test' : `${slow.length} tests`} timed out on unmutated code: ${slow.join('; ')}. Make it faster or raise the per-test timeout; under load it fails on clean code and every mutant it covers ends inconclusive.`
            : failures.length ? ` Failing on unmutated code: ${failedTests(e.adapter, baseline)}.` : ''
          const missingHint = missing.size ? ` Listed in .devloops worktree.entries or --link, but not in this checkout, so not in the copy: ${[...missing].join(', ')}.` : ''
          throw new Error(`the test command fails on unmutated code in the disposable copy (${how}); fix that first, or add the untracked files it needs to .devloops worktree.entries (or --link them).${named}${missingHint}${parallel}${reportHint}\n${baseline.out.slice(-1500)}`)
        }
        for (const slot of activeSlots) slot.allowed.add(key)
      }
    }

    const progress = { files: covered, total: todo.length, done: 0, killed: 0, survived: 0, other: 0, carried: 0, running: [] }
    const report = () => {
      if (!live) return
      try { update(live.runRoot, r => r.ops?.[live.ctx.op] ? { ...r, ops: { ...r.ops, [live.ctx.op]: { ...r.ops[live.ctx.op], progress: { ...progress, at: new Date().toISOString() } } } } : undefined) } catch { /* progress is a view, never a reason to stop */ }
    }
    report()

    // Each slot takes the next mutant whose test command it proved healthy, breaks its own copy of the file, runs, and puts it back.
    const pending = [...todo]
    await Promise.all(slots.map(async slot => {
      while (true) {
        if (Date.now() > budgetEnds) return
        const pos = pending.findIndex(idx => slot.allowed.has(queue[idx].entry.key))
        if (pos < 0) return
        const i = pending.splice(pos, 1)[0]
        const m = queue[i]
        const { test: testCmd, fastTest, adapter: mAdapter, timeout: mTimeout, timeoutGiven } = m.entry
        const limit = timeoutGiven ? mTimeout : limits.get(m.entry.key)
        const path = join(slot.worktree, m.file)
        const original = m.lines.join('\n')
        progress.running = [...progress.running.filter(x => x.slot !== slot.n), { slot: slot.n, mutant: `${m.file}:${m.line}`, to: m.to.slice(0, 80) }]
        report()
        writeFileSync(path, m.lines.with(m.line - 1, m.mutated).join('\n'))
        let restored = false
        try {
          // Whether it parses was settled before the cap was spent (above): only mutants that may be valid get here.
          const valid = m.valid
          const began = Date.now()
          {
            stats.mutants++
            const exec = await runTests(fastTest, slot, limit, stats)
            const first = readReport(mAdapter, exec.report)
            let judged = judge(exec, mAdapter, first)
            // One failing run can be a flaky test. A kill counts when the mutant fails again: the second run is a
            // kill itself, failing the same test (name and file) the same way (adapters.mjs confirmKill; the exit
            // adapter: fails again at all). The second run first asks for the failed tests alone: a real kill
            // shows there at a fraction of the suite's time. Anything else there (no match, another failure
            // kind, a match it cannot tie to a file), and the whole command runs again, as it always did. Two
            // narrowed runs in a row that confirm nothing mean the filter does not fit: not tried again in this call.
            if (judged.outcome === 'killed') {
              const names = new Set((first?.failures ?? []).map(f => f.name))
              const confirm = (exec, narrowed) => confirmKill(mAdapter, first, exec, readReport(mAdapter, exec.report), { narrowed })
              const narrow = mAdapter !== 'exit' && stats.narrow_misses < 2 ? only(mAdapter, testCmd, [...names]) : null
              let held = false, why = null
              if (narrow) {
                stats.mutants++; stats.narrowed++
                const c = confirm(await runTests(narrow.command, slot, limit, stats, narrow.env), true)
                held = c.confirmed
                stats.narrow_misses = held ? 0 : stats.narrow_misses + 1
              }
              if (!held) {
                stats.mutants++
                const again = await runTests(testCmd, slot, limit, stats)
                if (mAdapter === 'exit') {
                  held = !again.timedOut && again.code !== 0 && again.code !== null
                  if (again.timedOut) why = `the second run timed out after ${again.seconds} s`
                } else ({ confirmed: held, why } = confirm(again, false))
              }
              if (!held) judged = { outcome: 'inconclusive', why: `the mutant failed a test once, but a second run did not confirm it${why ? ` (${why})` : ''}: a flaky test, not a kill. Fix or quarantine the flaky test and run again` }
            }
            // A failure the report cannot pin on the mutant is checked against the unmutated code, in this slot, now.
            if (judged.recheck) {
              writeFileSync(path, original); restored = true
              stats.rechecks++; stats.baselines++
              const clean = await runTests(testCmd, slot, mTimeout, stats)
              judged = { ...settle(judged, healthy(mAdapter, clean)), rechecked: true }
              // Which test failed on clean code is the lead to follow (seen: a test near its timeout under load).
              const onClean = judged.outcome === 'infra' ? failedTests(mAdapter, clean) : ''
              if (onClean) judged.why += `; failing on clean code: ${onClean}`
            }
            // A failing run of code nobody could check may be a parse error, not a test catching the change.
            const outcome = judged.outcome === 'killed' && valid === null ? 'unverified' : judged.outcome
            outcomes[i] = { ...row(m), outcome, ...(judged.kill_kind && outcome === 'killed' ? { kill_kind: judged.kill_kind } : {}),
              ...(judged.why ? { why: judged.why } : {}), ...(judged.rechecked ? { rechecked: true } : {}), log: exec.out.slice(-1500) }
          }
          results.push(outcomes[i])
          const o = outcomes[i].outcome
          progress.done++; progress[o === 'killed' ? 'killed' : o === 'survived' ? 'survived' : 'other']++
          progress.running = progress.running.filter(x => x.slot !== slot.n)
          progress.last = { mutant: `${m.file}:${m.line}`, outcome: o, tail: String(outcomes[i].log ?? '').trim().split('\n').slice(-3).join('\n').slice(-300) }
          report()
          // syntax_checked: true/false is the checker's answer; null means nothing here can check this file type.
          note('mutate.mutant', { mutant: m.id, outcome: o, kill_kind: outcomes[i].kill_kind ?? null, rechecked: Boolean(outcomes[i].rechecked), slot: slot.n, syntax_checked: valid, elapsed_ms: Date.now() - began })
        } finally { if (!restored) writeFileSync(path, original) }
      }
    }))
    // What the budget left unrun is recorded as not run, never dropped.
    for (const i of todo) if (!outcomes[i]) outcomes[i] = { ...row(queue[i]), outcome: 'skipped', why: slots.length ? `the --budget of ${opt.budget}s ran out` : 'no mutation capacity became free within the --budget' }
    // In queue order, whatever order the slots finished in.
    results.splice(0, results.length, ...outcomes.filter(Boolean))
  } finally {
    const slots = active?.slots ?? []
    const left = slots.filter(slot => slot.worktree && existsSync(slot.worktree)).length
    cleanup()
    note('mutate.cleanup', { outcome: slots.some(slot => slot.worktree && existsSync(slot.worktree)) ? 'worktree left behind' : 'ok', slots: left })
  }

  const byId = Object.fromEntries(results.map(r => [r.id, r.outcome]))
  const summary = { ...tally(byId), carried: carriedIds.length, unsupported, tree,
    stats: { adapter: primaryAdapter, slots: stats.slots, mutant_runs: stats.mutants, narrowed_runs: stats.narrowed, baseline_runs: stats.baselines, rechecks: stats.rechecks, peak_test_processes: stats.peak, waited_ms: stats.waited_ms, elapsed_ms: Date.now() - stats.began, max_rss_mb: Math.round(process.resourceUsage().maxRSS / 1024) } }
  const label = { killed: 'killed  ', survived: 'SURVIVED', invalid: 'invalid ', timeout: 'timeout ', infra: 'infra   ', inconclusive: 'unclear ', unverified: 'UNVERIFIED', skipped: 'not run ', collection: 'collect ', build: 'build   ', no_tests: 'NO TESTS' }
  // Rows not run are counted per file with their reason, never printed one by one: the full rows are in the log.
  const notRun = new Map()
  for (const r of results.filter(r => r.outcome === 'skipped')) { const key = `${r.file}\0${r.why ?? ''}`; notRun.set(key, (notRun.get(key) ?? 0) + 1) }
  for (const r of results.filter(r => r.outcome !== 'skipped')) console.log(`${label[r.outcome]} ${r.file}:${r.line}  ${r.from}  ->  ${r.to}${['survived', 'timeout', 'unverified', 'skipped', 'infra', 'inconclusive', 'no_tests'].includes(r.outcome) ? `  [${r.id}]` : ''}${r.kill_kind && r.kill_kind !== 'assertion' ? `  (${r.kill_kind}, clean code passed)` : ''}${r.why && r.outcome !== 'killed' ? `  (${r.why})` : ''}`)
  for (const [key, n] of notRun) { const [file, why] = key.split('\0'); console.log(`not run: ${file} ${n}${why ? ` (${why})` : ''}`) }
  if (notRun.size) console.log('Mutants not run need a reason before test review passes, per file: loop.mjs mutant accept <file> "<why>" (each one\'s id is in the log)')
  const notCovered = scope.filter(f => !covered.includes(f))
  console.log(`\n${summary.killed} of ${summary.valid} valid mutants killed` +
    [summary.invalid && `${summary.invalid} did not parse (not counted)`, summary.build && `${summary.build} did not compile (not counted)`,
      summary.collection && `${summary.collection} broke test collection (not counted)`, summary.unverified && `${summary.unverified} failed but could not be checked for valid syntax (not counted)`,
      summary.timeout && `${summary.timeout} timed out`,
      (summary.infra + summary.inconclusive + summary.no_tests) && `${summary.infra + summary.inconclusive + summary.no_tests} inconclusive`,
      summary.skipped && `${summary.skipped} not run`, unsupported.length && `${unsupported.length} file(s) not mutated`].filter(Boolean).map(s => `, ${s}`).join(''))
  console.log(`runs: ${stats.mutants} mutant, ${stats.baselines} unmutated (${stats.rechecks} rechecks), ${stats.slots} slot${stats.slots === 1 ? '' : 's'}, peak ${stats.peak} test processes, ${summary.stats.elapsed_ms} ms`)
  if (summary.survived) console.log('Each SURVIVED line is behaviour no test checks: add a test, or say why the mutant changes nothing observable (loop.mjs mutant accept <id> "<why>").')
  if (summary.unverified) console.log('UNVERIFIED: the tests failed, but no syntax checker for this file type is installed (typescript in the project), so it may be a parse error.')
  if (summary.timeout + summary.infra + summary.inconclusive + summary.no_tests) console.log('Timeouts, infra and inconclusive runs say nothing about the tests; look at them and run again before counting anything.')
  if (notCovered.length) console.log(`Changed source files not mutated in this call: ${notCovered.join(', ')}`)
  if (outside.length) console.log(`Changed files of a type this runner cannot mutate (name them in the report): ${outside.join(', ')}`)
  if (laneSkipped.length) console.log(`Not mutated in the ${lane.name} lane (name them in the report): ${laneSkipped.join(', ')}`)
  console.log(`RESULT ${JSON.stringify(summary)}`)
  if (opt.explore) {
    // Read-only for the run; the rows still go to a file, so every outcome stays inspectable.
    const file = join(mkdtempSync(join(tmpdir(), 'story-loop-explore-')), 'mutants.json')
    writeFileSync(file, JSON.stringify({ status: 'explore', base, tree, identity, ...summary, results }, null, 2) + '\n')
    console.log(`every row: ${file}`)
    return console.log('explore: nothing recorded; test review is unchanged')
  }

  // Inside a run the result is evidence for test review, with the per-mutant log next to it:
  // for the run and attempt this call started in, and for no other.
  if (!live) return
  const { ctx } = live
  const log = keepLog('finished', { ...summary, results }) ?? fail(`the mutant log could not be written under ${runRoot}`)
  console.log(`every row: ${log}`)
  try {
    opUpdate(runRoot, ctx, (r, owned) => {
      // Calls on one tree and base merge per file: the newest call for a file replaces that
      // file's outcomes (its earlier log stays as history), other files keep theirs, in any
      // order the calls finish. Results of another run, attempt, tree, base or lane are other evidence:
      // on a re-signed lane no earlier coverage, outcome, kill kind or reason is carried.
      const had = r.evidence?.mutants
      const prev = had && had.tree === tree && had.base === base && (had.merge_base ?? had.base) === base && (had.run ?? ctx.run) === ctx.run && (had.attempt ?? ctx.attempt) === ctx.attempt && had.lane === lane.name ? had : {}
      const fileOf = id => id.split(':').slice(0, -2).join(':')
      const mine = new Set(owned)
      const merged = { ...Object.fromEntries(Object.entries(prev.outcomes ?? {}).filter(([id]) => !mine.has(fileOf(id)))),
        ...Object.fromEntries(Object.entries(byId).filter(([id]) => mine.has(fileOf(id)))) }
      const kinds = { ...Object.fromEntries(Object.entries(prev.kill_kinds ?? {}).filter(([id]) => !mine.has(fileOf(id)))),
        ...Object.fromEntries(results.filter(x => x.kill_kind && mine.has(x.file)).map(x => [x.id, x.kill_kind])) }
      const coveredAll = [...new Set([...(prev.covered ?? []), ...covered.filter(f => mine.has(f))])]
      // Carry forward file-level unmutatable waivers from earlier attempts ONLY when the file's
      // git blob SHA at HEAD is byte-for-byte identical to when it was accepted.
      const carriedWaivers = {}
      for (const f of scope) {
        if (coveredAll.includes(f) || prev.dispositions?.[f]) continue
        const w = r.mutant_file_waivers?.[f]
        if (!w?.sha || !w?.reason) continue
        try {
          if (git('rev-parse', `HEAD:${f}`).trim() === w.sha) carriedWaivers[f] = w.reason
        } catch {}
      }
      if (Object.keys(carriedWaivers).length) console.log(`carried unchanged file waiver(s): ${Object.keys(carriedWaivers).join(', ')}`)
      const mutants = {
        ...tally(merged), tree, base, merge_base: base, run: ctx.run, attempt: ctx.attempt, scope, outside, outcomes: merged, kill_kinds: kinds,
        lane: lane.name, lane_skipped: laneSkipped, identity: { ...prev.identity, [ctx.op]: identity },
        carried: [...new Set([...(prev.carried ?? []).filter(id => !mine.has(fileOf(id))), ...carriedIds.filter(id => mine.has(fileOf(id)))])],
        carried_from: carriedIds.length ? carry.from : (prev.carried_from ?? null),
        covered: coveredAll,
        unsupported: [...new Set([...(prev.unsupported ?? []), ...unsupported])],
        // Reasons are keyed by stable mutant id on this tree: they stand for the same mutant whichever call ran it.
        dispositions: { ...carriedWaivers, ...(prev.dispositions ?? {}) },
        logs: [...(prev.logs ?? []), log],
      }
      return { ...r, evidence: { ...r.evidence, mutants } }
    }, { log, summary }, r => (r.lane?.lane ?? null) === laneName ? null : `the story was re-signed as ${r.lane?.lane ?? 'no lane'} after this mutate started under ${laneName ?? 'no lane'}; run it again under the new lane`, { partial: true })
  } catch (error) {
    opEnd(runRoot, ctx, error.kind === 'stale' ? 'stale' : 'failed', error.message)
    live = null
    throw error
  }
  opEnd(runRoot, ctx, 'ok', `${summary.killed} of ${summary.valid} valid killed`)
  live = null
  emit(runRoot, { kind: 'note', text: `mutants: ${summary.killed} of ${summary.valid} valid killed` })
}
const fail = message => { throw new Error(message) }

// Counts per outcome; "valid" are the mutants that say something about the tests.
export const OUTCOMES = ['killed', 'survived', 'invalid', 'build', 'collection', 'timeout', 'infra', 'inconclusive', 'no_tests', 'unverified', 'skipped']
export function tally(outcomes) {
  const all = Object.values(outcomes)
  const count = outcome => all.filter(o => o === outcome).length
  const t = Object.fromEntries(OUTCOMES.map(o => [o, count(o)]))
  return { ...t, valid: t.killed + t.survived, total: all.length - t.skipped }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    cleanup()
    if (live) opEnd(live.runRoot, live.ctx, 'failed', error.message)
    console.error(`mutate: ${error.message}`)
    process.exit(error.kind === 'stale' ? 4 : 1)
  })
}
