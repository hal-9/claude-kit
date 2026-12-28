#!/usr/bin/env node
// The quality gate: what a machine can say about the diff before any reviewer
// reads it. Lint on the changed files must be clean, and every slop signal in
// the added lines is removed or stands with a recorded reason.
//   node quality.mjs [--base <base>] --lint '<command>' [--lint '<command>']...
//   node quality.mjs [--base <base>] --no-lint "<why this repo has no linter for these files>"
//   node quality.mjs --explore --lint '<command>'   look only: prints, records nothing, changes no gate
// A recorded run is the replacement of the quality gate's one unit: from its start until it
// records a result, the gate is not satisfied, and its result (clean or failed) is the gate's
// result, whatever an earlier run said. --base must be the run's base; change that with
// loop.mjs put base, which decides every diff-scoped gate again.
// Signals, read from the added lines only (what was there before is not this change's):
//   lint-disable        a linter or type checker switched off in place
//   skipped-test        a test skipped, pending or focused
//   workaround-comment  a comment that explains a shortcut instead of removing it
//   bare-comment        new comment lines in a file that link no URL (one signal per file)
//   new-doc             a markdown file this change adds
//   size                the diff's code (test files not counted) is larger than the lane the human signed off
//   lane                a run outside the heavy lane changes what the lane table calls hard to undo (HARD_PATH)
// and from what the diff takes out of the tests (a weakened test passes as easily as a fixed one):
//   deleted-test        a test file deleted
//   fewer-tests         a test file declares fewer tests than before
//   fewer-assertions    a test file asserts fewer times than before
//   acceptance-changed  a blind acceptance test (loop.mjs put acceptance) changed after it was committed
// The result is this attempt's evidence for the code tree it ran on.
// ponytail: textual signals, one regex per kind. Structural measures (complexity,
// duplication) are the repo's linter's job: pass it with --lint.
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GRAPH, findRoot, load, update, emit, gitIn, dirty, headTree, headCommit, baseName, diffBase, opStart, opUpdate, opEnd, qualityProblem, subjectOf, isTestFile } from './loop.mjs'
import { sanitizeOutput } from './diag.mjs'
import { changedLines } from './mutate.mjs'

const fail = message => { throw new Error(message) }
// ponytail: a fixed margin for carrying the human's size acceptance to grown code.
const SIZE_CARRY = 1.25
const GENERATED = /(^|\/)(package-lock\.json|yarn\.lock|bun\.lockb?|Gemfile\.lock|pnpm-lock\.yaml|schema\.rb|structure\.sql)$|\.snap$|\.min\.(js|css)$/
// What the lane table calls hard to undo, read from the changed paths: migrations and schema files
// for certain, and paths that plainly name auth, billing or payments.
// ponytail: path words are a heuristic; it misses hard changes in plainly named files and
// flags harmless ones in an auth folder. A diff-aware rule (a new column, a changed route) if it misleads.
export const HARD_PATH = /(^|\/)(db\/migrate|migrations?)\/|(^|\/)(schema\.rb|structure\.sql|schema\.prisma)$|(^|[\/_.-])(auth|oauth|authentication|authorization|billing|payments?)([\/_.-]|$)/i
const COMMENT = String.raw`(?:^|\s)(?:#(?![0-9a-f]{3,8}\b)|//|/\*|\*(?=\s)|<!--|-#|--)`
const DOC_FILE = /\.mdx?$/i
const SIGNALS = [
  ['lint-disable', /rubocop:(?:disable|todo)|eslint-disable|biome-ignore|oxlint-disable|@ts-(?:ignore|expect-error|nocheck)|stylelint-disable|haml-lint:disable|(?:v8|c8|istanbul)\s+ignore\b|#\s*(?:ruff:\s*)?noqa\b|#\s*type:\s*ignore|\/\/\s*nolint\b/, file => !DOC_FILE.test(file)],
  ['skipped-test', /\b(?:xit|xdescribe|xcontext|fit|fdescribe|fcontext)\b|\b(?:it|describe|context|test)\.(?:skip|only|todo)\b|^\s*(?:skip|pending)\s*(?:\(|['"`]|$)/, file => isTestFile(file)],
  ['workaround-comment', new RegExp(`${COMMENT}.*\\b(?:workaround|hack|for now|temporar(?:y|ily)|quick fix|TODO|FIXME|XXX)\\b`, 'i'), file => !DOC_FILE.test(file)],
]

// Whole-line comments only, and not the ones a tool reads. A comment stays without a reason when its
// block links a URL (an outside cause, like an upstream bug); anything else belongs in names, types or tests.
// ponytail: a comment after code on the same line, and the body lines of a /* */ block, go unseen.
const COMMENT_LINE = /^\s*(?:#(?=\s|$)|\/\/|\/\*|\{\/\*|<!--|-#|--\s)/
const TOOL_COMMENT = /frozen_string_literal|\/\*\s*(?:globals?|exported|eslint)\b|\b(?:en)?coding:|\btyped:|shellcheck|prettier-ignore|@jsx|@vite|webpack[A-Z]|<reference\b|sourceMappingURL|#__PURE__/
export function bareComments(file, lines) {
  if (DOC_FILE.test(file)) return {}
  const blocks = []
  for (const [line, text] of lines) {
    if (!COMMENT_LINE.test(text) || TOOL_COMMENT.test(text) || SIGNALS.some(([, pattern, applies]) => applies(file) && pattern.test(text))) continue
    const last = blocks.at(-1)
    if (last && last.end === line - 1) { last.end = line; last.text += `\n${text}` } else blocks.push({ start: line, end: line, text })
  }
  const bare = blocks.filter(b => !/https?:\/\//.test(b.text))
  return bare.length ? { [`${file}:bare-comment`]: { kind: 'bare-comment', file, text: `${bare.length} new comment${bare.length === 1 ? '' : 's'} without a URL (line ${bare.map(b => b.start).join(', ')}), e.g. ${bare[0].text.trim().split('\n')[0].slice(0, 120)}` } } : {}
}

// Net loss of tests and assertions in one test file's -U0 diff: a changed assertion is one out and
// one in, so only what the file loses counts. { "<file>:<kind>": { kind, file, text } }.
const TEST_DECL = /^\s*(?:it|test|specify|scenario|example)\s*[(\s'"`]|^\s*def\s+test_|^\s*(?:it|test)\.each\b/
const ASSERTION = /\b(?:expect|assert\w*|refute\w*|should(?:_not)?)\s*[(.\s{]|\.to(?:_not)?\s*[(\s]|\.(?:toBe|toEqual|toMatch|toHaveBeenCalled\w*|toThrow)\b/
export function weakenedFor(file, diff) {
  const lines = diff.split('\n').filter(l => /^[+-](?![+-]{2} )/.test(l))
  const net = re => lines.filter(l => l[0] === '-' && re.test(l.slice(1))).length - lines.filter(l => l[0] === '+' && re.test(l.slice(1))).length
  const first = re => lines.find(l => l[0] === '-' && re.test(l.slice(1)))?.slice(1).trim().slice(0, 160)
  const flags = {}
  const tests = net(TEST_DECL), asserts = net(ASSERTION)
  if (tests > 0) flags[`${file}:fewer-tests`] = { kind: 'fewer-tests', file, text: `${tests} test${tests === 1 ? '' : 's'} fewer, e.g. ${first(TEST_DECL)}` }
  if (asserts > 0) flags[`${file}:fewer-assertions`] = { kind: 'fewer-assertions', file, text: `${asserts} assertion${asserts === 1 ? '' : 's'} fewer, e.g. ${first(ASSERTION)}` }
  return flags
}

// The signals in one file's added lines: { "<file>:<line>:<kind>": { kind, file, line, text } }.
export function signalsFor(file, lines) {
  const flags = {}
  for (const [line, text] of lines) for (const [kind, pattern, applies] of SIGNALS) {
    if (applies(file) && pattern.test(text)) flags[`${file}:${line}:${kind}`] = { kind, file, line, text: text.trim().slice(0, 200) }
  }
  return flags
}

function runLint(command, cwd) {
  return new Promise(done => {
    let out = ''
    const child = spawn('sh', ['-c', command], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    const keep = chunk => { out = (out + chunk).slice(-(1 << 20)) }
    child.stdout.on('data', keep); child.stderr.on('data', keep)
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 10 * 60_000)
    child.on('error', () => { clearTimeout(timer); done({ command, exit: 'did not run', output: sanitizeOutput(out, 2000) }) })
    child.on('close', (code, signal) => { clearTimeout(timer); done({ command, exit: code ?? (signal ? `signal ${signal}` : 'did not run'), output: sanitizeOutput(out, 2000) }) })
  })
}

async function main(argv) {
  const opt = { lint: [] }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--lint') opt.lint.push(argv[++i])
    else if (argv[i] === '--no-lint') opt.noLint = argv[++i]
    else if (argv[i] === '--base') opt.base = argv[++i]
    else if (argv[i] === '--explore') opt.explore = true
    else fail('usage: quality.mjs [--base <base>] --lint \'<command>\'... | --no-lint "<reason>"')
  }
  opt.lint.length || opt.noLint?.trim() || fail('name the lint command(s) for the changed files (--lint \'bundle exec rubocop app/x.rb\'), or say why there is none: --no-lint "<reason>"')
  const root = findRoot() ?? fail('no active story-loop run here')
  const run = load(root)
  const base = opt.base ?? run.base ?? fail('record the base branch first (loop.mjs put base <branch>), or pass --base')
  // Evidence for one base is not evidence for another: a helper base that differs from the run's is refused.
  if (opt.base && run.base && !opt.explore && baseName(opt.base) !== baseName(run.base))
    fail(`--base ${opt.base} is not the run's base ${run.base}; the gate decides against the run's base. Change it with loop.mjs put base <branch>, or look without recording: --explore`)
  dirty(root) && fail('the checkout has uncommitted changes; the gate covers committed code')
  const git = gitIn(root)
  // The subject is frozen before anything is read: every line scanned and every result
  // stamped is this commit's. A commit or edit that lands while lint runs is other code.
  // ponytail: lint runs in the live checkout, compared before and after; an edit that is made
  // and undone while lint runs goes unseen. Run lint in a detached worktree to close that.
  const commit = headCommit(root) ?? fail('not a git checkout')
  const tree = headTree(root)
  const merge_base = subjectOf(root, { ...run, base }).merge_base
  // Exploration runs the same checks and keeps nothing: no claim, no evidence, no gate change.
  const ctx = opt.explore ? null : opStart(root, 'quality', 'quality', { base, merge_base, lint: opt.lint, subject: { commit, tree } }, ['quality'])
  try {
    const range = `${diffBase(git, base)}...${commit}`
    const files = git('diff', '--name-only', '--diff-filter=AMR', range).split('\n').filter(Boolean)
    let flags = {}
    for (const file of files) {
      if (GENERATED.test(file)) continue
      const wanted = new Set(changedLines(git('diff', '-U0', range, '--', file)))
      if (!wanted.size) continue
      let source = ''
      try { source = git('show', `${commit}:${file}`) } catch { continue }
      if (source.includes('\0')) continue // a binary file has no lines to read
      const lines = source.split('\n').map((text, i) => [i + 1, text]).filter(([n]) => wanted.has(n))
      flags = { ...flags, ...signalsFor(file, lines), ...bareComments(file, lines) }
    }
    // ponytail: every new markdown file is asked about; the gate cannot know which the contract named.
    for (const file of git('diff', '--name-only', '--diff-filter=A', range).split('\n').filter(f => DOC_FILE.test(f) && !f.startsWith('.changeset/')))
      flags[`${file}:new-doc`] = { kind: 'new-doc', file, text: 'new markdown file; keep it only if the contract asks for it' }
    // What the diff takes out of the tests. Folding a redundant test into another is fine and
    // is accepted with the test that still protects the behaviour; a quietly dropped one is not.
    for (const row of git('diff', '--name-status', '-M', range).split('\n').filter(Boolean)) {
      const [status, ...names] = row.split('\t')
      const file = names.at(-1)
      if (!isTestFile(names[0]) && !isTestFile(file)) continue
      if (status.startsWith('D')) flags[`${file}:deleted-test`] = { kind: 'deleted-test', file, text: 'test file deleted' }
      else if (/^[MR]/.test(status)) flags = { ...flags, ...weakenedFor(file, git('diff', '-U0', '-M', range, '--', ...new Set(names))) }
    }
    // The blind acceptance tests were written from the Test Steps before any code: the build makes them
    // pass, it does not change them. A change is decided like any signal (a wrong expectation fixed, with why).
    if (run.acceptance?.commit) {
      let touched = []
      try { touched = git('diff', '--name-only', run.acceptance.commit, commit, '--', ...run.acceptance.files).split('\n').filter(Boolean) } catch {}
      for (const file of touched) flags[`${file}:acceptance-changed`] = { kind: 'acceptance-changed', file, text: `changed since the blind acceptance tests were committed (${run.acceptance.commit.slice(0, 7)})` }
    }
    // Tests are sized by the behaviour they protect, not by a line budget: the lane budgets the code only.
    const size = { files: 0, added: 0, removed: 0, tests: 0 }
    for (const row of git('-c', 'core.quotePath=false', 'diff', '--numstat', '--no-renames', range).split('\n').filter(Boolean)) {
      const [added, removed, file] = row.split('\t')
      if (GENERATED.test(file)) continue
      size.files += 1; size.added += Number(added) || 0; size.removed += Number(removed) || 0
      if (isTestFile(file)) size.tests += (Number(added) || 0) + (Number(removed) || 0)
    }
    const code = s => (s?.added ?? 0) + (s?.removed ?? 0) - (s?.tests ?? 0)
    const lane = run.lane?.lane ?? null
    const budget = GRAPH.lanes[lane]?.diff_lines ?? null
    if (budget !== null && code(size) > budget)
      flags.size = { kind: 'size', text: `${code(size)} changed lines of code (+${size.tests} in tests); the ${lane} lane was signed off for ${budget}. Split the story, or have the human accept the size` }
    // The lane was proposed from the story text and signed; the diff is what was built. Re-signing into heavy clears it.
    const hard = lane && lane !== 'heavy' ? git('-c', 'core.quotePath=false', 'diff', '--name-only', range).split('\n').filter(f => f && !isTestFile(f) && !GENERATED.test(f) && HARD_PATH.test(f)) : []
    if (hard.length)
      flags.lane = { kind: 'lane', text: `the ${lane} lane, but this changes what the lane table calls hard to undo: ${hard.slice(0, 5).join(', ')}${hard.length > 5 ? `, and ${hard.length - 5} more` : ''}. Re-sign into heavy with the human, or accept with why it is not` }
    // Run multiple linters (e.g. RuboCop, ESLint, Stylelint) in parallel instead of serially.
    const lint = await Promise.all(opt.lint.map(command => runLint(command, root)))
    const moved = () => headTree(root) !== tree || dirty(root)
      ? `the code moved while lint ran (${commit.slice(0, 7)} was checked, the checkout is now ${headCommit(root)?.slice(0, 7)}${dirty(root) ? ' with uncommitted changes' : ''}); run quality.mjs again on it` : null
    if (opt.explore) {
      for (const l of lint) console.log(`lint ${l.exit === 0 ? 'clean ' : 'FAILED'}  ${l.command}${l.exit === 0 ? '' : `\n${l.output}`}`)
      for (const [id, f] of Object.entries(flags)) console.log(`SIGNAL    ${id}  ${f.text}`)
      return console.log('explore: nothing recorded; the quality gate is unchanged')
    }
    const blobOf = (rev, file) => { try { return git('rev-parse', `${rev}:${file}`).trim() } catch { return null } }
    const next = opUpdate(root, ctx, r => {
      const earlier = r.evidence?.quality
      // On the same tree every disposition stays. Across commits, a file-scoped signal's accepted
      // reason carries forward ONLY when that exact file's git blob SHA and signal text are unchanged.
      const kept = earlier?.tree === tree ? Object.fromEntries(Object.entries(earlier.dispositions ?? {}).filter(([id]) => id in flags)) : {}
      const priorQualities = [earlier, ...(r.history ?? []).map(h => h.evidence?.quality).reverse()].filter(Boolean)
      for (const [id, f] of Object.entries(flags)) {
        if (id in kept || !f.file) continue
        const prevQ = priorQualities.find(q => q.commit && q.dispositions?.[id] && q.flags?.[id]?.text === f.text)
        if (!prevQ) continue
        const nowBlob = blobOf(commit, f.file)
        if (nowBlob && nowBlob === blobOf(prevQ.commit, f.file)) kept[id] = prevQ.dispositions[id]
      }
      // The human's yes to the story's size outlives code added after it, up to a quarter more.
      const accepted = earlier?.dispositions?.size
      const was = code(earlier?.size)
      if (flags.size && !kept.size && /^human:/i.test(accepted ?? '') && code(size) <= was * SIZE_CARRY)
        kept.size = `${accepted.replace(/ \(carried from \d+ lines\)$/, '')} (carried from ${was} lines)`
      const quality = { tree, commit, base: baseName(base), merge_base, op: ctx.op, seq: ctx.seq, lint, no_lint: opt.noLint ?? null, flags, dispositions: kept, size: { ...size, lane, budget }, at: new Date().toISOString() }
      return { ...r, evidence: { ...r.evidence, quality } }
    }, { flags, lint, size, subject: { commit, tree } }, moved)
    const q = next.evidence.quality
    for (const l of lint) console.log(`lint ${l.exit === 0 ? 'clean ' : 'FAILED'}  ${l.command}${l.exit === 0 ? '' : `\n${l.output}`}`)
    if (opt.noLint) console.log(`no lint: ${opt.noLint}`)
    console.log(`${size.files} files, +${size.added} −${size.removed}: ${code(size)} lines of code, ${size.tests} in tests${budget === null ? '' : ` (${lane} lane: ${budget} lines of code)`}`)
    for (const [id, f] of Object.entries(flags)) console.log(`${q.dispositions[id] ? 'accepted' : 'SIGNAL  '}  ${id}  ${f.text}`)
    const problem = qualityProblem(q)
    // Run again after a later stage changed the code (tests for surviving mutants): a clean
    // result stamps the passed gate with that code, so it is current without a round back.
    if (!problem && next.stages.quality?.status === 'passed' && next.stages.quality.tree !== tree)
      update(root, r => r.stages.quality?.status === 'passed' && r.evidence?.quality?.tree === tree
        ? { ...r, stages: { ...r.stages, quality: { ...r.stages.quality, tree, commit, refreshed_at: new Date().toISOString() } } } : undefined)
    console.log(problem ? `quality gate: ${problem}` : 'quality gate: clean')
    emit(root, { kind: 'note', text: `quality gate: ${Object.keys(flags).length} signal${Object.keys(flags).length === 1 ? '' : 's'}, lint ${lint.every(l => l.exit === 0) ? 'clean' : 'failed'}` })
    opEnd(root, ctx, 'ok', problem ?? 'clean')
    if (problem) process.exitCode = 1
  } catch (error) {
    if (ctx) opEnd(root, ctx, error.kind === 'stale' ? 'stale' : 'failed', error.message)
    throw error
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(`quality: ${error.message}`); process.exit(error.kind === 'stale' ? 4 : 1) })
}
