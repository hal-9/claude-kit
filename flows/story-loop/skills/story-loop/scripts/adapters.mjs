// Test-result adapters for mutate.mjs: what one test run says, read from the runner's own
// structured report instead of its exit code. A mutant counts as behaviourally killed only
// when the report attributes the failure to the code under test (see judge()).
//
// Each adapter reads the file the test command writes to $STORY_LOOP_REPORT:
//   node    node --test --test-reporter=$STORY_LOOP_NODE_REPORTER --test-reporter-destination=$STORY_LOOP_REPORT <files>
//   jest    npx jest --json --outputFile=$STORY_LOOP_REPORT <files>
//   vitest  npx vitest run --reporter=json --outputFile=$STORY_LOOP_REPORT <files>
//   rspec   bundle exec rspec --format json --out $STORY_LOOP_REPORT <files>
//   bun     bun test --reporter=junit --reporter-outfile=$STORY_LOOP_REPORT <files>
//   exit    no report: only the exit code. Never chosen silently; every failure is then
//           checked against the unmutated code before it counts (kill_kind "exit-code").
// A report that is missing or does not parse is "inconclusive", never a kill.
import { fileURLToPath } from 'node:url'

export const ADAPTERS = ['node', 'jest', 'vitest', 'rspec', 'bun', 'exit']
export const NODE_REPORTER = fileURLToPath(new URL('./reporters/node-json.mjs', import.meta.url))

// The adapter a command names on its face, or null (the caller must then say --adapter).
export function detectAdapter(command) {
  const c = String(command)
  if (/\bnode\b[^|;&]*--test\b/.test(c) && c.includes('STORY_LOOP_REPORT')) return 'node'
  if (/\bjest\b/.test(c) && c.includes('STORY_LOOP_REPORT')) return 'jest'
  if (/\bvitest\b/.test(c) && c.includes('STORY_LOOP_REPORT')) return 'vitest'
  if (/\brspec\b/.test(c) && c.includes('STORY_LOOP_REPORT')) return 'rspec'
  if (/\bbun\b[^|;&]*\btest\b/.test(c) && c.includes('STORY_LOOP_REPORT')) return 'bun'
  return null
}

const INFRA = /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EADDRINUSE|EHOSTUNREACH)\b|could not connect to server|Connection refused|PG::ConnectionBad|Redis::CannotConnectError/i
const BUILD = /\bTS\d{4}\b|error TS\d+|SyntaxError|Cannot find module|Unexpected token/

// One normalized report: { tests, failures: [{ name, file, kind, message }] } (file: the test file, where
// the runner says; null where it does not) with kind one of
//   assertion   an expectation in a test body failed
//   runtime     a test body threw (TypeError, a failed call): attributable once clean code passes
//   setup       a hook (before/beforeAll/before(:all)) failed
//   timeout     one test ran out of time
//   collection  a test file could not be loaded or nothing was collected
//   build       a compile or type error while loading
export function parseReport(adapter, text) {
  if (adapter === 'node') return parseNode(text)
  if (adapter === 'jest' || adapter === 'vitest') return parseJest(text)
  if (adapter === 'rspec') return parseRspec(text)
  if (adapter === 'bun') return parseJunit(text)
  throw new Error(`adapter ${adapter} has no report`)
}

function parseNode(text) {
  const rows = String(text).split('\n').filter(Boolean).map(line => JSON.parse(line))
  // A skipped or todo test did not run: it counts for nothing (a filter that matches nothing selects no tests).
  const tests = rows.filter(r => r.kind !== 'suite' && !r.skipped && !r.fileLevel)
  const failures = rows.filter(r => r.type === 'test:fail' && r.kind !== 'suite').map(r => {
    const message = String(r.message ?? '')
    const kind = r.failureType === 'hookFailed' || r.failureType === 'cancelledByParent' ? 'setup'
      : r.failureType === 'testTimeoutFailure' ? 'timeout'
      : r.assertion ? 'assertion'
      // A file that threw while loading is reported as one failed "test" named after the file, with no cause.
      : r.fileLevel ? (BUILD.test(message) ? 'build' : 'collection')
      : 'runtime'
    return { name: r.name, file: r.file ?? null, kind, message, code: r.code ?? null }
  })
  return { tests: tests.length, failures }
}

function parseJest(text) {
  const data = JSON.parse(text)
  if (!Array.isArray(data?.testResults)) throw new Error('no testResults')
  const failures = []
  let tests = 0
  for (const file of data.testResults) {
    const cases = Array.isArray(file.assertionResults) ? file.assertionResults : []
    tests += cases.filter(c => !['pending', 'skipped', 'todo'].includes(c.status)).length
    if (file.status === 'failed' && !cases.length) {
      const message = String(file.message ?? file.failureMessage ?? '')
      failures.push({ name: file.name, file: file.name ?? null, kind: BUILD.test(message) ? 'build' : 'collection', message })
    }
    for (const c of cases.filter(c => c.status === 'failed')) {
      const message = (c.failureMessages ?? []).join('\n')
      const assertion = (c.failureDetails ?? []).some(d => d?.matcherResult) || /expect\(|AssertionError|toBe|toEqual/.test(message)
      const kind = /Exceeded timeout|timed out/i.test(message) ? 'timeout'
        : assertion ? 'assertion'
        : /beforeAll|beforeEach|afterAll|afterEach/.test(message) ? 'setup' : 'runtime'
      failures.push({ name: c.fullName ?? c.title, file: file.name ?? null, kind, message })
    }
  }
  return { tests, failures }
}

function parseRspec(text) {
  const data = JSON.parse(text)
  if (!Array.isArray(data?.examples)) throw new Error('no examples')
  const failures = data.examples.filter(e => e.status === 'failed').map(e => {
    const cls = String(e.exception?.class ?? '')
    const message = String(e.exception?.message ?? '')
    const kind = /Timeout::Error/.test(cls) || /timed out/i.test(message) ? 'timeout'
      : /RSpec::Expectations::|RSpec::Mocks::MockExpectationError/.test(cls) ? 'assertion'
      : /before\(:(?:all|context|each)\)|around\b/.test(message) ? 'setup' : 'runtime'
    return { name: e.full_description, file: e.file_path ?? null, kind, message }
  })
  if ((data.summary?.errors_outside_of_examples_count ?? 0) > 0)
    failures.push({ name: 'outside of examples', file: null, kind: data.examples.length ? 'setup' : 'collection', message: String(data.messages ?? '') })
  return { tests: data.examples.filter(e => e.status !== 'pending').length, failures }
}

// JUnit XML as bun writes it: nested <testsuite>s (file, then describe blocks), one <testcase> per
// test with a <failure type=…> or <skipped/>. A hook failure is a testcase bun names "(unnamed)".
// A file that fails to load is left out of bun's report: the run then exits nonzero with no failure
// listed, which judge() calls inconclusive. ponytail: a tag scanner for the shape bun writes, not an XML parser.
const XML_ENTITY = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const unxml = s => String(s ?? '').replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (m, d, h, n) => d ? String.fromCodePoint(Number(d)) : h ? String.fromCodePoint(parseInt(h, 16)) : XML_ENTITY[n] ?? m)
const attr = (tag, name) => { const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`)); return m ? unxml(m[1]) : null }
function parseJunit(text) {
  if (!/<testsuites?\b/.test(text)) throw new Error('no testsuites')
  const suites = [], failures = []
  let tests = 0, current = null
  for (const [tag] of String(text).matchAll(/<\/?(?:testsuite|testcase|failure|error|skipped)\b[^>]*>/g)) {
    const name = tag.match(/^<\/?(\w+)/)[1], closing = tag.startsWith('</'), empty = tag.endsWith('/>')
    if (name === 'testsuite') { if (closing) suites.pop(); else if (!empty) suites.push(attr(tag, 'name')); continue }
    if (name === 'testcase') {
      if (closing) { if (current && !current.skipped) tests++; current = null; continue }
      current = { name: [...suites, attr(tag, 'name')].join(' > '), file: suites[0] ?? null, noLine: attr(tag, 'line') === null }
      if (empty) { tests++; current = null }
      continue
    }
    if (!current || closing) continue
    if (name === 'skipped') { current.skipped = true; continue }
    const type = attr(tag, 'type') ?? '', message = attr(tag, 'message') ?? ''
    const kind = /TimeoutError/.test(type) || /timed out/i.test(message) ? 'timeout'
      : /AssertionError/.test(type) ? 'assertion'
      : current.noLine && /\(unnamed\)$/.test(current.name) ? 'setup'
      : BUILD.test(`${type}: ${message}`) ? 'build' : 'runtime'
    failures.push({ name: current.name, file: current.file, kind, message: `${type}: ${message}` })
  }
  return { tests, failures }
}

// The same command, narrowed to the named tests: { command, env }, or null when this adapter or
// this command cannot be narrowed safely. mutate.mjs uses it for the second run that tells a kill
// from a flaky test: a real kill fails again in the same test, and running that test alone shows
// it at a fraction of the suite's time. It is only ever a shortcut to "failed again": when the
// narrowed run does not show the same failure (the filter matched nothing, the name is spelled
// differently, the test passed), the caller runs the whole command, as before.
// Checked against the runners: node takes the pattern from NODE_OPTIONS (after the files it is
// ignored), bun and rspec take it after the files. ponytail: jest and vitest follow their
// documented -t; a mismatch there costs one short run and falls back.
const quote = s => `'${String(s).replace(/'/g, `'\\''`)}'`
const regex = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
export function only(adapter, command, names) {
  const list = [...new Set(names)].filter(Boolean).slice(0, 5)
  // A pipe, a redirect, a `;` or a background `&` after the runner: an option added at the end would land on something else.
  if (!list.length || /[|;<>]|&(?!&)(?<!&&)/.test(command)) return null
  const leaf = n => n.split(' > ').at(-1)
  if (adapter === 'node') return { command, env: { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --test-name-pattern=${JSON.stringify(list.map(regex).join('|'))}`.trim() } }
  if (adapter === 'bun') return { command: `${command} -t ${quote(list.map(n => regex(leaf(n))).join('|'))}`, env: {} }
  if (adapter === 'jest' || adapter === 'vitest') return { command: `${command} -t ${quote(list.map(regex).join('|'))}`, env: {} }
  if (adapter === 'rspec') return { command: `${command} ${list.map(n => `-e ${quote(n)}`).join(' ')}`, env: {} }
  return null
}

// Stop the first mutant run on its first failing test: a surviving mutant still runs every test,
// while a killed mutant exits at the first failure instead of running the rest of the suite, and
// confirmKill confirms that exact failure in a narrowed second run. Never applied to baselines or
// to commands with pipes/redirections.
export function failFast(adapter, command) {
  if (/[|;<>]|&(?!&)(?<!&&)/.test(command)) return command
  if (adapter === 'rspec' && !/(?:^|\s)(?:--fail-fast|--no-fail-fast)(?:\s|=|$)/.test(command)) return `${command} --fail-fast`
  if (adapter === 'jest' && !/(?:^|\s)(?:--bail|-b)(?:\s|=|$)/.test(command)) return `${command} --bail`
  if (adapter === 'vitest' && !/(?:^|\s)--bail(?:\s|=|$)/.test(command)) return `${command} --bail 1`
  if (adapter === 'bun' && !/(?:^|\s)--bail(?:\s|=|$)/.test(command)) return `${command} --bail`
  return command
}

// What one run of the test command says about a mutant, before any clean recheck:
//   { outcome, recheck, kill_kind, why }
// recheck: true means the outcome holds only if the unmutated code, run again in the same
// slot right after, passes (the failure is then the mutant's doing); otherwise it is infra.
export function judge(exec, adapter, report) {
  const { code, signal, timedOut, error } = exec
  if (error) return { outcome: 'infra', why: `the command could not run (${error.message ?? error})` }
  if (timedOut) return { outcome: 'timeout', why: `the test run timed out${exec.seconds ? ` after ${exec.seconds} s` : ''}` }
  if (code === 126 || code === 127) return { outcome: 'infra', why: 'the command itself could not run' }
  if (code === null || code > 128 || signal) return { outcome: 'inconclusive', why: `killed by a signal we did not send (${signal ?? code})` }
  if (adapter === 'exit') return code === 0 ? { outcome: 'survived' } : { outcome: 'killed', recheck: true, kill_kind: 'exit-code', why: 'nonzero exit; no structured report to attribute it' }
  if (!report) return { outcome: 'inconclusive', why: `no readable ${adapter} report was written to $STORY_LOOP_REPORT` }
  const { tests, failures } = report
  if (!tests && code === 0) return { outcome: 'no_tests', why: 'the run selected no tests' }
  if (code === 0) return failures.length ? { outcome: 'inconclusive', why: 'exit 0, but the report lists failures' } : { outcome: 'survived' }
  if (!failures.length) return { outcome: 'inconclusive', why: 'nonzero exit, but the report lists no failure' }
  if (failures.some(f => f.kind === 'build')) return { outcome: 'build', why: 'the mutant does not compile or type-check' }
  if (failures.some(f => f.kind === 'assertion')) return { outcome: 'killed', kill_kind: 'assertion' }
  if (failures.some(f => f.kind === 'collection') || !tests) return { outcome: 'collection', recheck: true, why: 'tests could not be collected' }
  // A runtime error, a failed hook or a per-test timeout: the mutant's doing only if clean code passes now.
  const kind = failures.some(f => f.kind === 'runtime') ? 'runtime' : failures.some(f => f.kind === 'setup') ? 'setup' : 'timeout'
  const suspicious = failures.some(f => INFRA.test(f.message) || INFRA.test(f.code ?? ''))
  return { outcome: 'killed', recheck: true, kill_kind: kind, why: suspicious ? 'the failure looks like a dependency outage' : `a ${kind} failure, not an assertion` }
}

// Whether a second run of a killed mutant confirms the kill: { confirmed, ambiguous?, why }. The second run
// is judged like the first (judge()), so a timeout, a signal, a missing or contradictory report confirms
// nothing, and then one of its failures must be one of the failures that made the first run a kill: the
// same test (its name and, where the report says, its file) failing the same way (kind). A test that
// fails an assertion once and throws when its setup is filtered out is not the same failure.
// narrowed: the second run selected tests by name; a match it cannot tie to a file could be a
// same-titled test elsewhere, so it is ambiguous and the caller runs the whole command instead.
// The exit adapter has no report: mutate.mjs keeps its weaker rule (fails again at all).
const KILL_KINDS = ['assertion', 'runtime', 'setup', 'timeout']
export function confirmKill(adapter, first, exec, report, { narrowed = false } = {}) {
  const judged = judge(exec, adapter, report)
  if (judged.outcome !== 'killed') return { confirmed: false, why: `the second run is no kill (${judged.why ?? judged.outcome})` }
  const same = (a, b) => a.name === b.name && a.kind === b.kind && (a.file ?? null) === (b.file ?? null)
  const wanted = (first?.failures ?? []).filter(f => KILL_KINDS.includes(f.kind))
  const hits = report.failures.filter(f => KILL_KINDS.includes(f.kind) && wanted.some(w => same(w, f)))
  if (!hits.length) return { confirmed: false, why: 'the second run did not fail the same test the same way' }
  if (narrowed && hits.every(f => !f.file)) return { confirmed: false, ambiguous: true, why: 'the narrowed run cannot tell which file its failing test is in' }
  return { confirmed: true }
}

// The final outcome once the clean recheck (if any) ran: healthy is whether unmutated code passed.
export function settle(judged, healthy) {
  if (!judged.recheck) return judged
  return healthy ? judged : { outcome: 'infra', why: `${judged.why ?? 'the failure'}; the unmutated code fails the same way now, so the failure is not the mutant's` }
}
