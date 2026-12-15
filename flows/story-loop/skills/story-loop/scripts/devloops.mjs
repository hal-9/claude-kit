// What story-loop takes from the repo's .devloops (the dev-loops config): the review angles
// the second review runs, the untracked files a worktree or a mutant copy needs, and the
// browser recipe verify starts the app with. `loop.mjs config` prints it with every problem
// found, so a typo shows before a run instead of as an angle that silently never ran.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { angleTrigger } from './angles.mjs'

// ponytail: a YAML subset (block maps and lists, block scalars, quoted and plain scalars, flow
// lists of scalars): the shapes dev-loops documents. Anchors, tags and multi-document files are
// refused with their line, never guessed. A real YAML parser if .devloops grows past that.
export function parseYaml(text) {
  const lines = text.split(/\r?\n/).map((raw, i) => ({ n: i + 1, raw, text: stripComment(raw) }))
    .filter(l => l.text.trim() !== '')
  let i = 0
  const indentOf = l => l.text.match(/^ */)[0].length
  const bad = (l, why) => { throw new Error(`line ${l.n}: ${why}`) }
  for (const l of lines) {
    if (/^\t/.test(l.raw)) bad(l, 'a tab in the indentation; YAML indents with spaces')
    if (/^---\s*$|^\.\.\.\s*$/.test(l.text) && l !== lines[0]) bad(l, 'a second document; .devloops holds one')
  }
  if (lines[0] && /^---\s*$/.test(lines[0].text)) i++

  function block(indent) {
    const l = lines[i]
    if (!l || indentOf(l) < indent) return null
    return /^ *- /.test(l.text) || /^ *-$/.test(l.text) ? list(indentOf(l)) : map(indentOf(l))
  }
  function map(indent) {
    const out = {}
    while (i < lines.length && indentOf(lines[i]) === indent && !/^ *-( |$)/.test(lines[i].text)) {
      const l = lines[i]
      const m = l.text.slice(indent).match(/^("(?:[^"\\]|\\.)*"|'[^']*'|[^:]+?):(?:\s+(.*)|\s*$)/) ?? bad(l, `expected "key: value", found "${l.text.trim()}"`)
      const key = scalar(m[1].trim(), l)
      Object.hasOwn(out, key) && bad(l, `the key "${key}" twice in one map`)
      i++
      out[key] = value(m[2]?.trim() ?? '', indent, l)
    }
    if (i < lines.length && indentOf(lines[i]) > indent) bad(lines[i], 'indented deeper than the key above it')
    return out
  }
  function list(indent) {
    const out = []
    while (i < lines.length && indentOf(lines[i]) === indent && /^ *-( |$)/.test(lines[i].text)) {
      const l = lines[i]
      const rest = l.text.slice(indent + 1).replace(/^ +/, '')
      if (rest === '') { i++; out.push(block(indent + 1)); continue }
      // "- key: v" opens a map whose keys line up with "key".
      if (/^("(?:[^"\\]|\\.)*"|'[^']*'|[^:'"{[][^:'"]*?):(\s|$)/.test(rest)) {
        const at = l.text.length - rest.length
        lines[i] = { ...l, text: ' '.repeat(at) + rest }
        out.push(map(at))
      } else { i++; out.push(value(rest, indent, l)) }
    }
    return out
  }
  function value(v, indent, l) {
    if (v === '') return block(indent + 1) ?? (lines[i] && indentOf(lines[i]) === indent && /^ *- /.test(lines[i].text) ? list(indent) : null)
    const blk = v.match(/^([>|])([+-]?)$/)
    if (blk) {
      const body = []
      const start = l.n
      // A block scalar keeps every raw line deeper than its key, blank lines included.
      const all = text.split(/\r?\n/)
      let k = start
      let deeper = null
      for (; k < all.length; k++) {
        const raw = all[k]
        if (raw.trim() === '') { body.push(''); continue }
        const ind = raw.match(/^ */)[0].length
        if (ind <= indent) break
        deeper ??= ind
        body.push(raw.slice(Math.min(ind, deeper)))
      }
      while (body.length && body.at(-1) === '') body.pop()
      while (i < lines.length && lines[i].n <= k) i++
      const joined = blk[1] === '|' ? body.join('\n') : body.reduce((s, x) => x === '' ? `${s}\n` : s === '' || s.endsWith('\n') ? s + x : `${s} ${x}`, '')
      return blk[2] === '-' ? joined : `${joined}\n`
    }
    return scalar(v, l)
  }
  function scalar(v, l) {
    if (/^"/.test(v)) { try { return JSON.parse(v) } catch { bad(l, `a double-quoted string that does not close: ${v}`) } }
    if (/^'/.test(v)) return /^'(?:[^']|'')*'$/.test(v) ? v.slice(1, -1).replace(/''/g, "'") : bad(l, `a single-quoted string that does not close: ${v}`)
    if (/^[[{]/.test(v)) return flow(v, l)
    if (/^[&*!][\w-]/.test(v)) bad(l, `an anchor, alias or tag (${v.split(/\s/)[0]}), which this reader does not follow`)
    if (/^(true|false)$/i.test(v)) return v.toLowerCase() === 'true'
    if (/^(null|~)$/.test(v)) return null
    if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v)
    return v
  }
  // A flow collection on one line: [a, b], { k: v, k2: [x] }, nested, with quoted strings.
  function flow(v, l) {
    let k = 0
    const ws = () => { while (/\s/.test(v[k] ?? '')) k++ }
    const item = stops => {
      ws()
      if (v[k] === '[' || v[k] === '{') return coll()
      const q = v[k] === '"' || v[k] === "'" ? v[k] : null
      let start = k
      if (q) { k++; while (k < v.length && !(v[k] === q && (q === "'" || v[k - 1] !== '\\'))) k++; k++ }
      else while (k < v.length && !stops.includes(v[k])) k++
      return scalar(v.slice(start, k).trim(), l)
    }
    const coll = () => {
      const open = v[k++]
      const close = open === '[' ? ']' : '}'
      const out = open === '[' ? [] : {}
      ws()
      while (v[k] !== close) {
        k >= v.length && bad(l, `a flow ${open === '[' ? 'list' : 'map'} that does not close: ${v}`)
        if (open === '[') out.push(item(',]'))
        else {
          const key = item(':,}')
          ws(); v[k] === ':' || bad(l, `a flow map entry without ":" in ${v}`); k++
          out[key] = item(',}')
        }
        ws()
        if (v[k] === ',') { k++; ws() }
      }
      k++
      return out
    }
    const out = coll()
    ws()
    k === v.length || bad(l, `text after a flow collection: ${v.slice(k)}`)
    return out
  }
  const doc = block(0)
  if (i < lines.length) bad(lines[i], 'not part of the document above it (check the indentation)')
  return doc ?? {}
}

// A # starts a comment at the line's start or after a space, outside quotes.
function stripComment(line) {
  let quote = null
  for (let k = 0; k < line.length; k++) {
    const c = line[k]
    if (quote) { if (c === quote && (quote === "'" || line[k - 1] !== '\\')) quote = null; continue }
    if (c === '"' || c === "'") { if (k === 0 || /[\s:\-[,{]/.test(line[k - 1])) quote = c; continue }
    if (c === '#' && (k === 0 || /\s/.test(line[k - 1]))) return line.slice(0, k).replace(/\s+$/, '')
  }
  return line.replace(/\s+$/, '')
}

const FILES = ['.devloops', '.devloops.yaml', '.devloops.yml', '.devloops.json']

// The config as story-loop reads it, or { file: null } when the repo has none. Never throws:
// a file that does not read is a problem in the result, and nothing is taken from it.
export function readDevloops(root) {
  for (const name of FILES) {
    let text
    try { text = readFileSync(join(root, name), 'utf8') } catch (error) { if (error.code === 'EISDIR' || error.code === 'ENOENT' || error.code === 'ENOTDIR') continue; return { file: name, problems: [{ level: 'error', where: name, what: error.message }] } }
    try { return { file: name, ...takeFrom(name.endsWith('.json') ? JSON.parse(text) : parseYaml(text)) } }
    catch (error) { return { file: name, angles: [], worktree: null, uiReview: null, problems: [{ level: 'error', where: name, what: `does not read: ${error.message}; story-loop takes nothing from it` }] } }
  }
  return { file: null, angles: [], worktree: null, uiReview: null, problems: [] }
}

function takeFrom(doc) {
  const problems = []
  const problem = (level, where, what) => problems.push({ level, where, what })
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { angles: [], worktree: null, uiReview: null, problems: [{ level: 'error', where: 'top level', what: 'is not a map of settings' }] }
  const angles = []
  for (const [gate, conf] of Object.entries(doc.gates ?? {})) {
    if (conf?.angles == null) continue
    if (!Array.isArray(conf.angles)) { problem('error', `gates.${gate}.angles`, 'is not a list'); continue }
    const seen = new Map()
    conf.angles.forEach((raw, k) => {
      const where = `gates.${gate}.angles[${k}]`
      const a = typeof raw === 'string' ? { name: raw } : raw
      if (!a || typeof a !== 'object' || typeof a.name !== 'string' || !a.name.trim()) return problem('error', where, 'has no name')
      if (seen.has(a.name)) problem('warning', where, `"${a.name}" is listed twice in this gate (also at [${seen.get(a.name)}]); the later entry wins`)
      seen.set(a.name, k)
      const prompt = typeof a.prompt === 'string' ? a.prompt.trim() : null
      if (a.prompt !== undefined && !prompt) problem('error', where, `"${a.name}" has an empty prompt; it would run as nothing`)
      const entry = { gate, name: a.name, prompt, enabled: a.enabled !== false, mandatory: a.mandatory === true }
      const at = angles.findIndex(x => x.gate === gate && x.name === a.name)
      at < 0 ? angles.push(entry) : angles.splice(at, 1, entry)
    })
  }
  // The same angle in two gates is one check for story-loop, which has one review: the first prompt runs.
  const byName = new Map()
  for (const a of angles.filter(x => x.prompt && x.enabled)) {
    const other = byName.get(a.name)
    if (other && other.prompt !== a.prompt) problem('warning', `gates.${a.gate}.angles`, `"${a.name}" has another prompt in gates.${other.gate}; story-loop runs the one in gates.${other.gate}`)
    if (!other) byName.set(a.name, a)
  }
  let worktree = null
  if (doc.worktree?.entries != null) {
    if (!Array.isArray(doc.worktree.entries)) problem('error', 'worktree.entries', 'is not a list')
    else worktree = doc.worktree.entries.flatMap((e, k) => {
      const where = `worktree.entries[${k}]`
      if (!e || typeof e.path !== 'string' || !e.path.trim()) { problem('error', where, 'has no path'); return [] }
      const mode = e.mode ?? 'link'
      if (!['copy', 'link'].includes(mode)) { problem('error', where, `mode "${mode}" is neither copy nor link`); return [] }
      if (/^\/|(^|\/)\.\.(\/|$)/.test(e.path)) { problem('error', where, `"${e.path}" leaves the checkout`); return [] }
      return [{ path: e.path, mode }]
    })
  }
  let uiReview = null
  if (doc.uiReview != null) {
    const u = doc.uiReview
    uiReview = { command: u.run?.command ?? null, readyUrl: u.run?.readyUrl ?? null, login: Boolean(u.login), serverLog: u.serverLogPath ?? null, exceptionPattern: u.serverLogExceptionPattern ?? null }
    if (!uiReview.command) problem('warning', 'uiReview.run.command', 'is missing; verify works out how to boot the app itself')
    if (!uiReview.readyUrl) problem('warning', 'uiReview.run.readyUrl', 'is missing; nothing says when the app is up')
    if (uiReview.exceptionPattern) { try { new RegExp(uiReview.exceptionPattern) } catch (error) { problem('error', 'uiReview.serverLogExceptionPattern', `is not a valid pattern (${error.message}); no check would fail on a server error`) } }
  }
  return { angles, worktree, uiReview, problems }
}

// What `loop.mjs config` prints.
export function configReport(c) {
  if (!c.file) return 'No .devloops in this repository: no repo review angles, node_modules linked into worktrees, and verify works out the boot itself.'
  const cut = s => { const one = s.replace(/\s+/g, ' '); return one.length > 90 ? `${one.slice(0, 89)}…` : one }
  const run = c.angles.filter(a => a.prompt && a.enabled)
  const off = c.angles.filter(a => a.prompt && !a.enabled)
  const builtin = c.angles.filter(a => !a.prompt)
  const lines = [`${c.file}: what story-loop takes from it`, '',
    `Review angles the second review runs (${run.length}):`,
    ...(run.length ? run.flatMap(a => { const t = angleTrigger(a.prompt); return [`  ${a.name}  (gates.${a.gate})  ${cut(a.prompt)}`, `      ${t ? `runs only when the diff touches: ${t.join(', ')}` : 'runs on every diff (its prompt opens with no "Only applies when the diff touches <paths>." sentence of paths alone)'}`] }) : ['  none']),
  ]
  if (off.length) lines.push(`Switched off (enabled: false): ${off.map(a => a.name).join(', ')}`)
  if (builtin.length) lines.push(`Not run, no prompt (dev-loops' own reviewers): ${[...new Set(builtin.map(a => a.name))].join(', ')}`)
  lines.push('', 'Worktree and mutant copies get:', c.worktree?.length ? `  ${c.worktree.map(e => `${e.path} (${e.mode})`).join(', ')}` : '  node_modules (link), the default')
  lines.push('', 'Browser recipe for verify:', c.uiReview ? `  boot: ${c.uiReview.command ?? 'not given'} · ready at: ${c.uiReview.readyUrl ?? 'not given'} · login: ${c.uiReview.login ? 'given' : 'not given'} · server log checked: ${c.uiReview.serverLog && c.uiReview.exceptionPattern ? c.uiReview.serverLog : 'no'}` : '  none (no uiReview block)')
  const mark = { error: '✘', warning: '!' }
  lines.push('', c.problems.length ? `Problems (${c.problems.length}):` : 'No problems.', ...c.problems.map(p => `  ${mark[p.level]} ${p.where}: ${p.what}`))
  return lines.join('\n')
}
