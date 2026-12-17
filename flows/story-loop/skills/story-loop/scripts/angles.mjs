// How deep the second review's angles go, decided from facts before anything is spent:
// which angles the diff can concern at all, which model an angle has earned, and whether a
// finding points at something that exists. Pure functions; loop.mjs wires them in.
// None of this touches the second reviewer itself: that review always runs (GUARANTEES.md).
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

// A path glob as a pattern: ** any depth, * within one segment, {a,b} alternatives.
function globPart(glob) {
  let out = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*' && glob[i + 1] === '*') { out += '.*'; i++; if (glob[i + 1] === '/') i++ }
    else if (c === '*') out += '[^/]*'
    else if (c === '{') { const end = glob.indexOf('}', i); if (end < 0) { out += '\\{'; continue } out += `(?:${glob.slice(i + 1, end).split(',').map(globPart).join('|')})`; i = end }
    else out += c.replace(/[.+?^$()|[\]\\]/g, '\\$&')
  }
  return out
}
export function globRegex(glob) {
  return new RegExp(`^${globPart(glob)}$`)
}

// The paths an angle's own prompt limits it to, or null when the prompt names no such limit.
// Teams already write the condition into the prompt, because the angle agent has to obey it:
//   "Only applies when the diff touches config/locales/**. If it does not, return a clean no-op."
// That sentence is read here, and only when it is nothing but paths: globs, joined by commas
// and "or", with remarks in brackets. Anything else in it (a second condition, "or the PR claims
// to …") is a judgement, not a path: the angle then runs and decides for itself.
// ponytail: a spelled convention, not a config key, because .devloops is dev-loops' schema and
// refuses keys it does not know. `loop.mjs config` shows what was read, so a miss is visible.
const PATHISH = /^[\w.@/*{},-]+$/
export function angleTrigger(prompt) {
  const m = String(prompt ?? '').replace(/\s+/g, ' ').match(/only appl(?:ies|y) when the diff touches (.+?)(?:;|\. |\.$|$)/i)
  if (!m) return null
  // Brackets hold remarks ("(Ruby, HAML/ERB views)"); what stays outside them has to be paths only.
  let bare = m[1]
  while (/\([^()]*\)/.test(bare)) bare = bare.replace(/\([^()]*\)/g, ' ')
  const parts = splitOutsideBraces(bare)?.map(s => s.trim().replace(/^`|`$/g, '')).filter(Boolean)
  return parts?.length && parts.every(p => PATHISH.test(p) && /[/*.]/.test(p)) ? parts : null
}
// Commas and "or" separate paths only outside a brace group ({app/**,lib/**} is one path). Braces
// that do not balance, or nest (globRegex reads one level), make the condition unreadable: null.
function splitOutsideBraces(text) {
  const parts = []
  let depth = 0, from = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '{' && ++depth > 1) return null
    if (c === '}' && --depth < 0) return null
    if (depth) continue
    const or = /^or\b/i.test(text.slice(i)) && (i === 0 || /\W/.test(text[i - 1]))
    if (c === ',' || or) { parts.push(text.slice(from, i)); i += or ? 1 : 0; from = i + 1 }
  }
  return depth ? null : [...parts, text.slice(from)]
}

const norm = s => String(s).toLowerCase().replace(/[-_\s]+/g, ' ').trim()
// What the ledger knows about one angle, over its most recent `window` runs with findings:
// { runs, findings, fixed }. Ledger keys are "<source>:<verdict>", an angle's source "angle <name>".
export function angleRecord(entries, name, window = 5) {
  const mine = []
  for (const e of entries) {
    let findings = 0, fixed = 0
    for (const [key, n] of Object.entries(e.findings ?? {})) {
      const at = key.lastIndexOf(':'), verdict = key.slice(at + 1)
      if (norm(key.slice(0, at)).replace(/^angle /, '') !== norm(name) || !/^angle[\s_-]/i.test(key) || verdict === 'duplicate') continue
      findings += n; if (verdict === 'fixed' || verdict === 'fix_requested') fixed += n
    }
    if (findings) mine.push({ findings, fixed })
  }
  const recent = mine.slice(-window)
  return { runs: recent.length, findings: recent.reduce((n, r) => n + r.findings, 0), fixed: recent.reduce((n, r) => n + r.fixed, 0) }
}

// The plan for one review request: every angle with whether it runs, on which tier, and the fact
// that decided it. angles: [{ name, prompt }] (standards has no prompt limit and always runs).
// files: the paths the review diff changes. rule: graph.json `angles.probation`.
// scope: 'full' | 'delta'. isTest: path => boolean (used on test-only deltas).
const TEST_GLOB = /(?:^|\/)(?:spec|specs|test|tests|__tests__)(?:\/|$)|[._](?:spec|test)\./i
export function anglePlan({ angles, files, entries = [], rule = {}, scope = 'full', isTest = () => false }) {
  const { runs = 3, findings = 8, fix_rate = 0.15, fixed_per_run = 1, window = 5 } = rule
  const testOnlyDelta = scope === 'delta' && files.length > 0 && files.every(isTest)
  const recentEntries = entries.slice(-window)
  return angles.map(({ name, prompt }) => {
    const globs = angleTrigger(prompt)
    if (globs) {
      const tests = globs.map(globRegex)
      if (!files.some(f => tests.some(t => t.test(f))))
        return { name, run: false, why: `no changed file matches ${globs.join(', ')} (the angle's own condition)` }
    }
    // On a test-only delta (e.g. specs added to kill a mutant), the independent reviewer and standards
    // still review the new tests; app-focused repo angles (query perf, blast radius, input validation)
    // do not apply unless their own path condition explicitly targets tests.
    if (testOnlyDelta && name !== 'standards' && !(globs && globs.some(g => TEST_GLOB.test(g)))) {
      return { name, run: false, why: 'delta changes test files only; the independent reviewer and standards review the new tests' }
    }
    const rec = angleRecord(entries, name, window)
    const noisy = rec.runs >= runs && rec.findings >= findings && rec.fixed / rec.findings < fix_rate
    // The floor: a low fix rate alone never demotes an angle that still earns real fixes. Saving
    // Opus is the goal; the defects it catches are what the saving may not cost.
    const earns = rec.fixed >= fixed_per_run * rec.runs
    const weak = noisy && !earns
    // On a delta round, a repo angle (not standards) that produced zero fixed findings across the
    // last `runs`..`window` ledger runs runs on the smaller model, while keeping Opus on full reviews.
    const coldOnDelta = !weak && scope === 'delta' && name !== 'standards' && recentEntries.length >= runs && rec.fixed === 0
    return { name, run: true, tier: weak || coldOnDelta ? 'sonnet' : 'opus',
      why: weak ? `${rec.fixed} of its last ${rec.findings} findings were fixed, over ${rec.runs} runs: it runs on the smaller model until its fix rate is back at ${Math.round(fix_rate * 100)}%, and the retro decides whether to rewrite or drop it`
        : coldOnDelta ? `0 fixes in the last ${recentEntries.length} runs: runs on the smaller model for delta rounds (keeps the larger model on full reviews)`
        : noisy ? `${rec.fixed} of its last ${rec.findings} findings were fixed, but that is ${rec.fixed} fixes over ${rec.runs} runs: it stays on the larger model, and the retro decides whether to tighten it`
        : globs ? `the diff touches ${globs.join(', ')}` : 'no path condition in its prompt' }
  })
}

// Whether a finding points at something that exists: the reason it does not, or null.
// A file it names is in the checkout and has that line. A standards finding either quotes the
// rule it says was broken, from a file that holds that text, or names the smell it is.
const squash = s => String(s).replace(/\s+/g, ' ').trim().toLowerCase()
export function anchorProblem(root, f, angle) {
  const inside = p => { const abs = resolve(root, String(p)); return abs.startsWith(resolve(root) + sep) ? abs : null }
  if (typeof f.file === 'string' && f.file.trim()) {
    const abs = inside(f.file)
    if (!abs || !existsSync(abs)) return `it points at ${f.file}, which is not in this code`
    if (Number.isInteger(f.line)) {
      let lines = 0
      try { lines = readFileSync(abs, 'utf8').split('\n').length } catch { return null } // a directory or a binary: nothing to count
      if (f.line < 1 || f.line > lines) return `it points at ${f.file}:${f.line}, but the file has ${lines} lines`
    }
  }
  if (angle !== 'standards') return null
  if (f.rule && typeof f.rule === 'object') {
    const abs = typeof f.rule.file === 'string' ? inside(f.rule.file) : null
    if (!abs || !existsSync(abs)) return `the rule it cites is in ${f.rule.file ?? '(no file)'}, which is not in this code`
    const quote = squash(f.rule.quote ?? '')
    if (quote.length < 12) return 'the rule it cites is not quoted (rule.quote: the rule\'s own words, at least a clause)'
    let text = ''
    try { text = readFileSync(abs, 'utf8') } catch {}
    return squash(text).includes(quote) ? null : `${f.rule.file} does not contain the rule it quotes`
  }
  return typeof f.smell === 'string' && f.smell.trim() ? null : 'a standards finding quotes the documented rule it breaks (rule: { file, quote }) or names the smell it is (smell)'
}
// An unanchored claim that says it is serious is still looked at by a judge (a blocker is rejected
// only with evidence that it is wrong); a minor one is not worth a triage round.
export const anchorDecides = severity => !['blocker', 'major'].includes(severity)
