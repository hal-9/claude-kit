import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readFileSync, existsSync, readdirSync, rmSync, appendFileSync, realpathSync, renameSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  newRun, move, current, stopReason, GRAPH, verifyProblem, resultsFile, evidenceDir, storyId, issueRepo, remoteRepo,
  load, save, update, withLock, migrate, passProblem, findingsProblem, readInbox, addNote, deliver, staleStages,
  verifyRequest, commentsProblem, mutantsProblem, imageProblem, verifyReport, environmentProblem,
  FRESH, runProblem, laneProblem, qualityProblem, reviewRoundProblem, parkedRuns, lessonsProblem, verifyCarry, reviewScope, figmaRef, checksProblem,
  active, findRoot, gateProblems, isTestFile, dirty as dirtyOf, gitIn, clipProblem, runKey,
  SCHEMA, REVIEW_SCHEMA, storyProblem,
} from '../skills/story-loop/scripts/loop.mjs'
import { readLedger, summary, lessons, usage, ledgerFile, readHandled, ledgerEntry, stageDurations, typicalDurations } from '../skills/story-loop/scripts/ledger.mjs'
import { signalsFor, bareComments, HARD_PATH } from '../skills/story-loop/scripts/quality.mjs'
import { repo, withRun, PNG, B, ENV, META, LANE, greenEvidence } from './helpers.mjs'

const LOOP = fileURLToPath(new URL('../skills/story-loop/scripts/loop.mjs', import.meta.url))
const done = (run, ...stages) => stages.reduce((r, s) => move(move(r, 'start', s), 'pass', s), run)
const cli = (cwd, ...args) => spawnSync('node', [LOOP, ...args], { cwd, encoding: 'utf8' })
// results.json as the verifier writes it: the rows under the request id that start verify handed out
const written = (request, results) => JSON.stringify({ request, results })

test('a run starts from a Shortcut story or a GitHub issue, and keeps the issue\'s repo', () => {
  for (const input of ['SC-123', 'sc-123', '123', 'https://app.shortcut.com/acme/story/123/some-title']) assert.equal(storyId(input), 'sc-123', input)
  for (const input of ['gh-45', 'GH-45', '#45', 'https://github.com/acme/app/issues/45']) assert.equal(storyId(input), 'gh-45', input)
  for (const input of ['', 'setup', 'https://github.com/acme/app/pull/45']) assert.equal(storyId(input), null, input)
  assert.equal(issueRepo('https://github.com/Acme/App/issues/45'), 'acme/app')
  assert.equal(remoteRepo('git@github.com:acme/app.git'), 'acme/app')
  assert.equal(remoteRepo('https://github.com/acme/app'), 'acme/app')
})

test('init refuses an issue from another repository', () => {
  const { dir, git } = repo()
  git('remote', 'add', 'origin', 'git@github.com:acme/app.git')
  const other = cli(dir, 'init', 'https://github.com/other/repo/issues/12')
  assert.equal(other.status, 1)
  assert.match(other.stderr, /belongs to other\/repo.*origin is acme\/app/)
  assert.equal(existsSync(join(dir, '.start-story', 'active.json')), false)
  assert.equal(cli(dir, 'init', 'https://github.com/acme/app/issues/12').status, 0)
  assert.equal(load(dir).repo, 'acme/app')
})

test('stages run in graph order only', () => {
  const run = newRun('sc-1')
  assert.equal(current(run), 'contract')
  assert.throws(() => move(run, 'start', 'build'), /not the current stage/)
  assert.throws(() => move(run, 'pass', 'contract'), /not running/)
  assert.equal(current(done(run, 'contract')), 'build')
})

test('back follows graph edges, resets later stages, keeps old evidence as history, and is capped', () => {
  let run = done(newRun('sc-1'), 'contract', 'build', 'quality', 'test_review', 'verify')
  run.evidence = { mutants: { killed: 3 } }
  run = move(run, 'start', 'second_review')
  assert.throws(() => move(run, 'back', 'second_review', 'contract', 'x'), /no edge/)
  assert.throws(() => move(run, 'back', 'second_review', 'build'), /needs a reason/)
  run = move(run, 'back', 'second_review', 'build', 'nil guard missing')
  assert.equal(current(run), 'build')
  assert.equal(run.stages.verify.status, 'pending')
  assert.equal(run.stages.verify.attempt, 2)
  assert.equal(run.stages.build.rounds, 1)
  assert.deepEqual(run.evidence, {})
  assert.deepEqual(run.history.at(-1).evidence, { mutants: { killed: 3 } })
  run.stages.build.rounds = GRAPH.maxRounds
  run = move(done(run, 'build', 'quality'), 'start', 'test_review')
  assert.throws(() => move(run, 'back', 'test_review', 'build', 'again'), /Park what is still open for the human review/)
})

test('a human can send a finished run back, and is not capped', () => {
  let run = done(newRun('sc-1'), ...GRAPH.stages.map(s => s.id))
  assert.throws(() => move(run, 'back', 'verify', 'build', 'human: x'), /not the current stage/)
  run.stages.build.rounds = GRAPH.maxRounds
  run = move(run, 'back', 'retro', 'build', 'human: use a scope')
  assert.equal(current(run), 'build')
  assert.equal(run.stages.build.rounds, GRAPH.maxRounds)
})

test('skips follow the per-stage policy', () => {
  assert.throws(() => move(newRun('sc-1'), 'skip', 'contract', undefined, 'already started'), /never skipped/)
  let run = done(newRun('sc-1'), 'contract', 'build', 'quality', 'test_review')
  assert.throws(() => move(run, 'skip', 'verify', undefined, 'no browser available'), /a wait, not a skip/)
  run = move(run, 'skip', 'verify', undefined, 'human: migration only, no page')
  assert.throws(() => move(run, 'skip', 'second_review', undefined, 'human: skip it'), /never skipped/)
})

test('verify counts against the approved check list, and only real screenshots in the folder count', () => {
  const root = mkdtempSync(join(tmpdir(), 'sl-verify-'))
  let run = { ...newRun('sc-1'), checks: [{ id: 'a', step: 1 }, { id: 'b', step: 1, case: 'mobile' }], checks_revision: 1, environment: ENV }
  assert.match(verifyProblem(root, run), /verify was not started on this attempt/)
  run.stages.verify.request = verifyRequest(run, 'tree-a')
  const write = (results, request = run.stages.verify.request.id) => writeFileSync(resultsFile(root, run), written(request, results))
  mkdirSync(evidenceDir(root, run), { recursive: true })
  writeFileSync(join(evidenceDir(root, run), 'a.png'), PNG)
  writeFileSync(join(evidenceDir(root, run), 'b.png'), PNG)
  const pass = (id, evidence = [`${id}.png`]) => ({ id, step: 1, ...(id === 'b' ? { case: 'mobile' } : {}), verdict: 'pass', evidence, ...META })

  assert.match(verifyProblem(root, run), /0 of 2 checks reported/)
  write([pass('a')])
  assert.match(verifyProblem(root, run), /1 of 2 checks reported; missing: b/)
  write([pass('a'), pass('a')])
  assert.match(verifyProblem(root, run), /reported twice/)
  write([pass('a'), pass('b'), pass('invented')])
  assert.match(verifyProblem(root, run), /"invented" is not in the approved check list/)
  write([pass('a'), { ...pass('b'), verdict: 'blocked' }])
  assert.match(verifyProblem(root, run), /"b" is "blocked"/)
  write([pass('a'), pass('b', ['.'])])
  assert.match(verifyProblem(root, run), /outside the evidence folder|not a file/)
  write([pass('a'), pass('b', ['../results.json'])])
  assert.match(verifyProblem(root, run), /outside the evidence folder/)
  symlinkSync(resultsFile(root, run), join(evidenceDir(root, run), 'link.png'))
  write([pass('a'), pass('b', ['link.png'])])
  assert.match(verifyProblem(root, run), /outside the evidence folder/)
  mkdirSync(join(evidenceDir(root, run), 'dir.png'))
  write([pass('a'), pass('b', ['dir.png'])])
  assert.match(verifyProblem(root, run), /not a file/)
  writeFileSync(join(evidenceDir(root, run), 'fake.png'), 'x'.repeat(200))
  write([pass('a'), pass('b', ['fake.png'])])
  assert.match(verifyProblem(root, run), /not a PNG, JPEG or WebP/)
  write([pass('a'), pass('b')])
  assert.equal(verifyProblem(root, run), null)
  // H01: passing results that were not written for this request never count
  writeFileSync(resultsFile(root, run), JSON.stringify([pass('a'), pass('b')])) // the format before 0.8: no request at all
  assert.match(verifyProblem(root, run), /carry request "none"/)
  write([pass('a'), pass('b')], verifyRequest({ ...run, id: 'earlier-run' }, 'tree-a').id)
  assert.match(verifyProblem(root, run), /belong to another attempt, check list or run/)
  write([pass('a'), pass('b')], verifyRequest(run, 'tree-b').id) // the same checks, run on other code
  assert.match(verifyProblem(root, run), /belong to another attempt/)
  write([pass('a'), pass('b')])
  assert.match(verifyProblem(root, { ...run, checks_revision: 2 }), /check list changed since verify started/) // same ids, new list
  // H24: a capture cut off mid-write keeps its header
  writeFileSync(join(evidenceDir(root, run), 'cut.png'), Buffer.concat([PNG.subarray(0, 40), Buffer.alloc(40)]))
  assert.match(imageProblem(evidenceDir(root, run), 'cut.png'), /cut off/)
  writeFileSync(join(evidenceDir(root, run), 'cut.jpg'), Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100)]))
  assert.match(imageProblem(evidenceDir(root, run), 'cut.jpg'), /cut off/)
  writeFileSync(join(evidenceDir(root, run), 'ok.jpg'), Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100), Buffer.from([0xff, 0xd9])]))
  assert.equal(imageProblem(evidenceDir(root, run), 'ok.jpg'), null)

  run = { ...run, checks: [] }
  assert.match(verifyProblem(root, run), /empty: no user journey/)
})

test('going back archives browser results, so an old attempt never passes the next one', () => {
  const { dir } = repo()
  const run = withRun(dir, { checks: [{ id: 'a', step: 1 }], environment: ENV })
  run.stages.verify.request = verifyRequest(run, 'tree-a')
  save(dir, run)
  mkdirSync(evidenceDir(dir, run), { recursive: true })
  writeFileSync(join(evidenceDir(dir, run), 'a.png'), PNG)
  writeFileSync(resultsFile(dir, run), written(run.stages.verify.request.id, [{ id: 'a', step: 1, verdict: 'pass', evidence: ['a.png'], ...META }]))
  assert.equal(verifyProblem(dir, run), null)
  update(dir, r => {
    for (const id of ['contract', 'build', 'quality', 'test_review', 'verify']) r.stages[id].status = 'passed'
    r.stages.second_review.status = 'running'
    return r
  })
  assert.equal(cli(dir, 'back', 'second_review', 'build', 'defect').status, 0)
  assert.match(verifyProblem(dir, load(dir)), /verify was not started on this attempt/)
  assert.equal(existsSync(resultsFile(dir, run)), false)
  assert.ok(existsSync(join(dir, '.start-story', 'sc-1', 'attempts', '1', 'results.json')))
  assert.ok(existsSync(join(dir, '.start-story', 'sc-1', 'attempts', '1', 'evidence', 'a.png')))
})

test('concurrent writers never lose each other\'s change', async () => {
  const { dir } = repo()
  withRun(dir)
  const url = new URL('../skills/story-loop/scripts/loop.mjs', import.meta.url).href
  const writers = Array.from({ length: 12 }, (_, i) => new Promise(ok => {
    const child = spawn('node', ['--input-type=module', '-e',
      `import { update } from ${JSON.stringify(url)}; update(${JSON.stringify(dir)}, r => ({ ...r, tasks: [...r.tasks, { id: ${i} }] }))`])
    child.on('close', ok)
  }))
  assert.deepEqual(await Promise.all(writers), Array(12).fill(0))
  const run = load(dir)
  assert.equal(run.tasks.length, 12)
  assert.equal(run.revision, 12)
})

test('a stale lock is broken once, and a live holder\'s lock is never broken', () => {
  const { dir } = repo()
  withRun(dir)
  const lock = join(dir, '.start-story', '.lock')
  mkdirSync(lock); writeFileSync(join(lock, 'pid'), '999999') // a dead holder
  update(dir, r => ({ ...r, title: 'after stale' }))
  assert.equal(load(dir).title, 'after stale')
  assert.equal(existsSync(lock), false)
  mkdirSync(lock); writeFileSync(join(lock, 'pid'), String(process.ppid)) // a live holder
  assert.throws(() => withLock(dir, () => {}, 200), /locked by another process/)
  assert.ok(existsSync(lock))
})

test('a corrupt state file is reported, not replaced, and recover restores the last good copy', () => {
  const { dir } = repo()
  withRun(dir)
  update(dir, r => ({ ...r, title: 'second' }))
  writeFileSync(join(dir, '.start-story', 'active.json'), '{"half')
  assert.throws(() => load(dir), /unreadable.*loop\.mjs recover/)
  assert.equal(cli(dir, 'status').status, 1)
  assert.equal(cli(dir, 'recover').status, 0)
  assert.equal(load(dir).title, 'Thing')
  assert.ok(readdirSync(join(dir, '.start-story')).some(f => f.startsWith('active.json.broken-')))
})

test('an old run migrates with its data and no fresh evidence', () => {
  const old = { story: 'sc-9', session: 's1', started_at: 'x', stages: Object.fromEntries(GRAPH.stages.map(s => [s.id, { status: 'passed', rounds: 0 }])), tasks: [1], findings: [], evidence: { mutants: { killed: 1 } } }
  const run = migrate(old)
  assert.equal(run.schema, SCHEMA)
  assert.equal(run.migrated_from, 1)
  assert.deepEqual(run.owner, { session: 's1', since: 'x', heartbeat: 0 })
  assert.deepEqual(run.tasks, [1])
  assert.equal(run.stages.verify.tree, undefined)
  // H18: passed stages that name no code tree prove nothing about the code now
  assert.deepEqual(staleStages(mkdtempSync(join(tmpdir(), 'sl-old-')), run, 'any-tree'), FRESH)
  // a 0.9 run (schema 2) keeps its owner and stops at the stage the graph gained since
  const { quality, review, retro, ...nine } = Object.fromEntries(GRAPH.stages.map(s => [s.id, { status: 'passed', rounds: 0, attempt: 1, tree: 't' }]))
  const from9 = migrate({ schema: 2, story: 'sc-9', started_at: 'x', owner: { session: 's2' }, stages: nine })
  assert.deepEqual([from9.migrated_from, from9.owner.session, current(from9), from9.stages.verify.tree], [2, 's2', 'quality', 't'])
  // something that is not a run is not turned into one
  assert.match(runProblem(migrate({ story: 'sc-9' })), /no stages/)
})

test('findings need a severity and a settled verdict with its reason or fix', () => {
  const f = over => ({ id: 'c1', severity: 'major', verdict: 'fixed', commit: 'abc', ...over })
  assert.equal(findingsProblem([f()]), null)
  assert.match(findingsProblem([f({ severity: undefined })]), /needs a severity/)
  assert.match(findingsProblem([f({ verdict: 'fix_requested' })]), /settle it first/)
  assert.match(findingsProblem([f({ commit: undefined })]), /names no commit/)
  assert.match(findingsProblem([f({ verdict: 'rejected' })]), /without a reason/)
  assert.match(findingsProblem([f({ verdict: 'parked', severity: 'blocker', note: 'later' })]), /never parked/)
  assert.match(findingsProblem([f({ verdict: 'parked', severity: 'question', note: 'design call' })]), /is parked: say what it means/)
  assert.equal(findingsProblem([f({ verdict: 'parked', severity: 'question', note: 'design call', impact: 'editors see two buttons', fix_cost: 'a small change, no new round' })]), null)
})

test('stages pass on evidence, not on a success message', () => {
  const { dir, git, commit } = repo()
  let run = withRun(dir, { checks: null })
  assert.match(passProblem(dir, run, 'contract'), /check list/)
  run = withRun(dir)
  git('checkout', '-q', 'main')
  assert.match(passProblem(dir, { ...run, lane: undefined }, 'contract'), /record the lane/)
  assert.match(passProblem(dir, run, 'contract'), /on "main", not the story branch/)
  git('checkout', '-q', B)
  assert.equal(passProblem(dir, run, 'contract'), null)

  assert.match(passProblem(dir, run, 'build'), /no tasks/)
  run.tasks = [{ title: 'a', status: 'running' }]
  assert.match(passProblem(dir, run, 'build'), /not accepted yet: a/)
  run.tasks = [{ title: 'a', status: 'accepted' }]
  writeFileSync(join(dir, 'a.txt'), 'dirty')
  assert.match(passProblem(dir, run, 'build'), /uncommitted/)
  commit()
  assert.equal(passProblem(dir, run, 'build'), null)

  assert.match(passProblem(dir, run, 'test_review'), /no mutation results/)
  run.evidence = { mutants: { tree: 'old' } }
  assert.match(passProblem(dir, run, 'test_review'), /older code/)
  const tree = git('rev-parse', 'HEAD^{tree}')
  const mb = git('merge-base', 'main', 'HEAD')
  run.evidence = { mutants: { tree, outcomes: { 'a.js:1:aaaaaa': 'killed' } } }
  assert.match(passProblem(dir, run, 'test_review'), /without the base their diff was taken from/, 'evidence of an older schema is not kept green')
  // the gate reads the per-mutant outcomes, never a count somebody summed up
  run.evidence = { mutants: { tree, base: mb, outcomes: { 'a.js:1:aaaaaa': 'invalid' } } }
  assert.match(passProblem(dir, run, 'test_review'), /no valid mutant/)
  run.evidence = { mutants: { tree, base: mb, outcomes: { 'a.js:1:aaaaaa': 'killed', 'a.js:2:bbbbbb': 'infra' } } }
  assert.match(passProblem(dir, run, 'test_review'), /inconclusive/)
  run.evidence = { mutants: { tree, base: mb, outcomes: { 'a.js:1:aaaaaa': 'killed' } } }
  assert.equal(passProblem(dir, run, 'test_review'), null)

  run.findings = [{ id: 'c1', source: 'codex', severity: 'major', verdict: 'open' }]
  assert.match(passProblem(dir, run, 'second_review'), /second_review was not started on this attempt/)
  run.stages.second_review.request = { id: 'q1', attempt: 1, tree, merge_base: mb, angles: ['standards'] }
  assert.match(passProblem(dir, run, 'second_review'), /record the review of this code/)
  const artifact = join(dir, '.start-story', 'q1.json')
  const answer = JSON.stringify({ schema: REVIEW_SCHEMA, request: 'q1', angles: [{ angle: 'standards', status: 'complete', findings: [] }] })
  writeFileSync(artifact, answer)
  const recorded = { reviewer: 'codex', request: 'q1', attempt: 1, tree, output: artifact, sha256: createHash('sha256').update(answer).digest('hex'), structured: true, angles: { standards: 'complete' }, sources: [] }
  run.reviews = [{ ...recorded, tree: 'older' }]
  assert.match(passProblem(dir, run, 'second_review'), /record the review of this code/)
  run.reviews = [{ ...recorded, request: 'q0' }] // the same code, answered for another request
  assert.match(passProblem(dir, run, 'second_review'), /record the review of this code/)
  run.reviews = [recorded]
  assert.match(passProblem(dir, run, 'second_review'), /did not complete: standards \(no answer\)/, 'the reviewer\'s own standards angle is not the standards agent')
  run.reviews = [recorded, { ...recorded, reviewer: 'angle-standards' }]
  assert.match(passProblem(dir, run, 'second_review'), /c1 is open/)
  writeFileSync(artifact, answer.replace('complete', 'failed'))
  assert.match(passProblem(dir, run, 'second_review'), /missing or changed since it was recorded/, 'an artifact edited after recording is not the review')

  assert.match(passProblem(dir, run, 'push'), /nothing published/)
})

test('a code change after the reviews makes their evidence stale until the run goes back', () => {
  const { dir, git, commit } = repo()
  const tree = git('rev-parse', 'HEAD^{tree}')
  const head = git('rev-parse', 'HEAD')
  const run = withRun(dir)
  for (const id of ['contract', 'build', 'quality', 'test_review', 'verify', 'second_review', 'push']) run.stages[id].status = 'passed'
  greenEvidence(run, dir)
  Object.assign(run, { pushed: { state: 'confirmed', sha: head }, ready: { sha: head }, ci: { sha: head, state: 'pending' }, copilot: { state: 'requested', head } })
  assert.deepEqual(staleStages(dir, run), [])
  assert.match(passProblem(dir, run, 'report'), /required CI is pending/)
  run.ci.state = 'pass'
  assert.match(passProblem(dir, run, 'report'), /report for HEAD is not posted/)
  commit()
  // verify was skipped on the human's word in this fixture; every gate that read the code is not current
  assert.deepEqual(staleStages(dir, run), ['quality', 'test_review', 'second_review'])
  assert.match(passProblem(dir, run, 'review'), /cover older code/)
  assert.match(passProblem(dir, run, 'report'), /cover older code/)
})

test('notes belong to their run, and a copied note is still delivered', () => {
  const { dir } = repo()
  withRun(dir)
  assert.equal(addNote(dir, { kind: 'note', text: 'use a scope' }), 'n1')
  assert.match(deliver(dir, 'copied from the board'), /use a scope/)
  assert.equal(readInbox(dir, load(dir))[0].status, 'copied')
  assert.match(deliver(dir, 'while working'), /\[n1\]/)
  assert.equal(readInbox(dir, load(dir))[0].status, 'delivered')
  assert.equal(deliver(dir, 'while working'), null)
  assert.deepEqual(readInbox(dir, { story: 'sc-2' }), [])
  assert.ok(readFileSync(join(dir, '.start-story', 'sc-1', 'inbox.json'), 'utf8').includes('use a scope'))
})

test('the stop gate holds until a stage waits, blocks, or all are done', () => {
  let run = newRun('sc-1')
  assert.match(stopReason(run), /stage "contract" is pending/)
  run = move(run, 'wait', 'contract', 'human', 'sign-off')
  assert.equal(stopReason(run), null)
  assert.throws(() => move(run, 'wait', 'contract', 'nobody', 'x'), /human \| copilot/)
  const all = done(newRun('sc-1'), ...GRAPH.stages.map(s => s.id))
  assert.equal(current(all), null)
  assert.equal(stopReason(all), null)
})

test('ending a run keeps its record', () => {
  const { dir } = repo()
  withRun(dir)
  assert.equal(cli(dir, 'end').status, 0)
  assert.equal(existsSync(join(dir, '.start-story', 'active.json')), false)
  assert.ok(readdirSync(join(dir, '.start-story', 'sc-1')).some(f => /^run-\d+\.json$/.test(f)))
})

test('the CLI refuses a pass without evidence', () => {
  const { dir } = repo()
  withRun(dir, { title: undefined })
  cli(dir, 'start', 'contract')
  const refused = cli(dir, 'pass', 'contract', 'signed off')
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /contract cannot pass: record title/)
  save(dir, { ...load(dir), title: 'x' })
  assert.equal(cli(dir, 'pass', 'contract', 'signed off').status, 0)
})

// ---- regressions from the 0.7.0 reliability review ------------------------------

// A run in a real checkout, at the verify stage, with one approved check.
function atVerify() {
  const r = repo()
  withRun(r.dir, { checks: [{ id: 'a', step: 1 }], checks_revision: 1, browser: 'chrome', environment: ENV })
  update(r.dir, run => { for (const id of ['contract', 'build', 'quality']) run.stages[id].status = 'passed'; Object.assign(run.stages.test_review, { status: 'skipped', reason: 'template only' }); return run })
  const report = (request, row = {}) => {
    const run = load(r.dir)
    mkdirSync(evidenceDir(r.dir, run), { recursive: true })
    writeFileSync(join(evidenceDir(r.dir, run), 'a.png'), PNG)
    writeFileSync(resultsFile(r.dir, run), written(request, [{ id: 'a', step: load(r.dir).checks[0].step, verdict: 'pass', evidence: ['a.png'], ...META, ...row }]))
  }
  const requestId = out => out.match(/verify request: (\S+)/)[1]
  return { ...r, report, requestId }
}

test('H01: browser results pass only for the request made before the browser ran, on the code that request named', () => {
  const { dir, git, commit, report, requestId } = atVerify()
  // the browser must test committed code
  writeFileSync(join(dir, 'a.txt'), 'uncommitted')
  assert.match(cli(dir, 'start', 'verify').stderr, /verify starts on committed code/)
  git('checkout', '-q', '--', 'a.txt')
  const first = requestId(cli(dir, 'start', 'verify').stdout)
  report(first)
  // code B is committed after the browser tested A (test review was skipped, so nothing else would notice)
  commit()
  const refused = cli(dir, 'pass', 'verify')
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /code changed since verify started/)
  assert.equal(load(dir).stages.verify.tree, undefined)
  // a new request for B: A's results are moved aside and count for nothing
  const second = requestId(cli(dir, 'start', 'verify').stdout)
  assert.notEqual(second, first)
  assert.match(cli(dir, 'pass', 'verify').stderr, /0 of 1 checks reported/)
  assert.ok(readdirSync(join(dir, '.start-story', 'sc-1', 'attempts')).some(n => n.startsWith('1-superseded')))
  // a slow verifier of the first request reports late
  report(first)
  assert.match(cli(dir, 'pass', 'verify').stderr, /belong to another attempt/)
  // uncommitted code at pass time
  report(second)
  writeFileSync(join(dir, 'a.txt'), 'uncommitted')
  assert.match(cli(dir, 'pass', 'verify').stderr, /uncommitted changes/)
  git('checkout', '-q', '--', 'a.txt')
  // a changed check list that keeps the old ids
  assert.equal(cli(dir, 'checks', 'set', '[{"id":"a","step":2}]').status, 0)
  // verify was running on the old list: it is reopened, and the old request is gone
  assert.match(cli(dir, 'pass', 'verify').stderr, /not started on this attempt/)
  const third = requestId(cli(dir, 'start', 'verify').stdout)
  report(third)
  assert.equal(cli(dir, 'pass', 'verify').status, 0)
  assert.equal(load(dir).stages.verify.tree, git('rev-parse', 'HEAD^{tree}'))
  // resuming the same request keeps what the verifier already wrote
  update(dir, run => { run.stages.verify.status = 'blocked'; return run })
  assert.equal(requestId(cli(dir, 'start', 'verify').stdout), third)
  assert.ok(existsSync(resultsFile(dir, load(dir))))
})

test('H01: a new run of the same story never passes on the previous run\'s browser results', () => {
  const { dir, report, requestId } = atVerify()
  report(requestId(cli(dir, 'start', 'verify').stdout))
  assert.equal(cli(dir, 'pass', 'verify').status, 0)
  assert.equal(cli(dir, 'end').status, 0)
  assert.equal(cli(dir, 'init', 'sc-1').status, 0)
  assert.ok(existsSync(join(dir, '.start-story', 'sc-1', 'results.json')), 'the old results are still on disk')
  update(dir, run => { Object.assign(run, { checks: [{ id: 'a', step: 1 }], checks_revision: 1, browser: 'chrome', environment: ENV }); run.stages.contract.status = 'passed'; run.stages.build.status = 'passed'; run.stages.quality.status = 'passed'; run.stages.test_review.status = 'skipped'; return run })
  assert.equal(cli(dir, 'start', 'verify').status, 0)
  assert.match(cli(dir, 'pass', 'verify').stderr, /0 of 1 checks reported/)
})

test('H02: a review is an artifact for one attempt and one code tree; the last attempt\'s never passes the next', () => {
  const { dir, git, commit } = repo()
  withRun(dir, { findings: [{ id: 'r1', source: 'codex', severity: 'minor', verdict: 'rejected', note: 'out of scope' }] })
  // everything ahead of push is passed except the stage itself, wherever it sits in its side-by-side group
  const before = stage => update(dir, run => {
    for (const id of GRAPH.stages.map(s => s.id)) { if (id === 'push') break; if (id !== stage) run.stages[id].status = 'passed' }
    return run
  })
  const answer = (name, text) => { const file = join(dir, '.start-story', name); writeFileSync(file, text); return file }
  const requestId = out => out.match(/review request: (\S+)/)[1]
  before('second_review')
  const out = answer('out.txt', 'No blocking findings. One minor: r1.')
  // the request is made before the reviewer runs, and names the code it is for
  const first = requestId(cli(dir, 'start', 'second_review').stdout)
  const A = git('rev-parse', 'HEAD')
  assert.deepEqual([load(dir).stages.second_review.request.commit, load(dir).stages.second_review.request.tree], [A, git('rev-parse', 'HEAD^{tree}')])
  assert.match(cli(dir, 'put', 'reviewer', 'codex').stderr, /recorded with its output/)
  assert.match(cli(dir, 'pass', 'second_review').stderr, /record the review of this code/)
  assert.match(cli(dir, 'review', 'codex', join(dir, '.start-story', 'empty.txt'), '--request', first).stderr, /cannot read/)
  assert.match(cli(dir, 'review', 'codex', out).stderr, /name the request this answer is for/)
  assert.match(cli(dir, 'review', 'codex', out, '--request', 'someone-elses').stderr, /An answer to an earlier request is history/)
  // the reviewer answered for A; meanwhile changed source was committed as B: its answer cannot be recorded for B
  commit()
  const late = cli(dir, 'review', 'codex', out, '--request', first)
  assert.equal(late.status, 1)
  assert.match(late.stderr, /the code changed since request .* was made.*that answer reviewed the older code/)
  assert.equal(load(dir).review, undefined)
  assert.match(cli(dir, 'pass', 'second_review').stderr, /code changed since this review was requested/)
  // a new request for B; the answer for A, read again under the new id, is not a fresh review once it is on record
  const second = requestId(cli(dir, 'start', 'second_review').stdout)
  assert.notEqual(second, first)
  const recordedB = cli(dir, 'review', 'codex', answer('b.txt', 'Reviewed B. No blocking findings.'), '--request', second)
  assert.equal(recordedB.status, 0, recordedB.stderr)
  const review = load(dir).review
  assert.deepEqual([review.reviewer, review.request, review.attempt, review.tree, review.commit], ['codex', second, 1, git('rev-parse', 'HEAD^{tree}'), git('rev-parse', 'HEAD')])
  assert.match(readFileSync(review.output, 'utf8'), /Reviewed B/)
  assert.match(review.output, new RegExp(`reviews/${second}\\.txt$`), 'one immutable file per request')
  // Free text is kept, but never read as "no findings": the gate waits for its structured transcription.
  assert.match(cli(dir, 'pass', 'second_review').stderr, /free text .*not read as "no findings"/)
  const transcribe = (request, raw) => {
    const sha = createHash('sha256').update(readFileSync(raw)).digest('hex')
    const file = answer(`t-${request}.json`, JSON.stringify({ schema: REVIEW_SCHEMA, request, transcribes: sha, angles: [{ angle: 'standards', status: 'complete', findings: [] }] }))
    return cli(dir, 'review', 'codex', file, '--request', request)
  }
  const standards = request => cli(dir, 'review', 'angle-standards', answer(`s-${request}.json`, JSON.stringify({ schema: REVIEW_SCHEMA, request, angles: [{ angle: 'standards', status: 'complete', findings: [] }] })), '--request', request)
  assert.equal(transcribe(second, review.output).status, 0)
  assert.match(cli(dir, 'pass', 'second_review').stderr, /did not complete: standards/)
  assert.equal(standards(second).status, 0)
  assert.equal(cli(dir, 'pass', 'second_review').status, 0)
  // back to build, a new commit, forward again: reviewer name and settled findings are all still there
  update(dir, run => { run.stages.push.status = 'running'; return run })
  assert.equal(cli(dir, 'back', 'push', 'build', 'defect found').status, 0)
  commit()
  before('second_review')
  assert.equal(load(dir).reviewer, 'codex')
  assert.match(cli(dir, 'pass', 'second_review').stderr, /was not started on this attempt/)
  const third = requestId(cli(dir, 'start', 'second_review').stdout)
  const refused = cli(dir, 'pass', 'second_review')
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /record the review of this code/)
  // the previous attempt's reviewer answers late, and the old answer file is offered again: neither is this attempt's review
  assert.match(cli(dir, 'review', 'codex', out, '--request', second).stderr, /An answer to an earlier request is history/)
  assert.match(cli(dir, 'review', 'codex', join(dir, '.start-story', 'b.txt'), '--request', third).stderr, /already recorded for request .*not a new review/)
  // starting again while the reviewer is still out keeps its request
  update(dir, run => { run.stages.second_review.status = 'blocked'; return run })
  assert.equal(requestId(cli(dir, 'start', 'second_review').stdout), third)
  assert.equal(cli(dir, 'review', 'codex', answer('c.txt', 'Reviewed the fix. Nothing new.'), '--request', third).status, 0)
  assert.equal(transcribe(third, load(dir).review.output).status, 0)
  assert.equal(standards(third).status, 0)
  assert.equal(cli(dir, 'pass', 'second_review').status, 0)
  assert.deepEqual([load(dir).review.attempt, load(dir).reviews.map(r => r.request)], [2, [second, second, second, third, third, third]])
  assert.ok(load(dir).reviews.every(r => existsSync(r.output)), 'the earlier answer is kept as history')
})

test('H12, H13: every fetched Copilot comment needs a finding, and an open one holds the review', () => {
  const run = newRun('sc-1')
  assert.match(commentsProblem(run), /were not fetched yet/)
  run.copilot = { review: { id: 9 }, comments: { review: 8, ids: [] } } // fetched for an earlier review
  assert.match(commentsProblem(run), /were not fetched yet/)
  run.copilot.comments = { review: 9, ids: [101, 102] }
  assert.match(commentsProblem(run), /2 of 2 Copilot comments have no finding \(comment ids: 101, 102\)/)
  run.findings = [{ id: 'k1', source: 'copilot', comment: 101, severity: 'minor', verdict: 'rejected', note: 'style' }]
  assert.match(commentsProblem(run), /1 of 2 .*102/)
  run.findings.push({ id: 'k2', source: 'copilot', comment: 102, severity: 'major', verdict: 'open' })
  assert.equal(commentsProblem(run), null)
  run.copilot.comments = { review: 9, ids: [] } // a fetched empty set is an answer
  assert.equal(commentsProblem({ ...run, findings: [] }), null)
  // Copilot that did not answer (or could not review) is said in the report, never a stop
  assert.equal(commentsProblem({ ...newRun('sc-1'), copilot: { state: 'timeout' } }), null)

  // the open major finding: no skip gets past it, and the last gate looks again
  const { dir, git } = repo()
  const head = git('rev-parse', 'HEAD')
  withRun(dir, { ...run, story: 'sc-1', branch: B, copilot: { state: 'reviewed', head, review: { id: 9, commit: head }, comments: { review: 9, ids: [101, 102] } },
    human_review: { comments: { ids: [], pr_state: 'OPEN', decision: 'APPROVED' } },
    pushed: { state: 'confirmed', sha: head }, ready: { sha: head }, ci: { sha: head, state: 'pass', required: [] }, report: { state: 'confirmed', sha: head, comment_id: 5 } })
  update(dir, r => {
    for (const id of GRAPH.stages.map(s => s.id)) r.stages[id] = { status: 'passed', rounds: 0, attempt: 1, tree: git('rev-parse', 'HEAD^{tree}') }
    r.stages.review.status = 'pending'; r.stages.retro.status = 'pending'
    return greenEvidence(r, dir)
  })
  const skipped = cli(dir, 'skip', 'review', 'no further work needed')
  assert.equal(skipped.status, 1)
  assert.match(skipped.stderr, /review is skipped only on the human's say-so/)
  cli(dir, 'start', 'review')
  assert.match(cli(dir, 'pass', 'review').stderr, /k2 is open/)
})

test('H15: a waiter that saw a stale lock cannot remove the lock that replaced it', () => {
  const { dir } = repo()
  withRun(dir)
  const lock = join(dir, '.start-story', '.lock')
  // Another process is in the middle of breaking the stale lock (it holds the guard):
  // this waiter sees the same stale lock and must leave it alone.
  mkdirSync(lock); writeFileSync(join(lock, 'pid'), '999999')
  mkdirSync(`${lock}.break`)
  assert.throws(() => withLock(dir, () => {}, 200), /locked by another process/)
  assert.equal(readFileSync(join(lock, 'pid'), 'utf8'), '999999')
  // That process finishes: the stale lock is gone and a live holder has replaced it.
  rmSync(lock, { recursive: true }); rmSync(`${lock}.break`, { recursive: true })
  mkdirSync(lock); writeFileSync(join(lock, 'pid'), String(process.ppid))
  assert.throws(() => withLock(dir, () => {}, 200), /locked by another process/)
  assert.equal(readFileSync(join(lock, 'pid'), 'utf8'), String(process.ppid), 'the live replacement is untouched')
  // With no guard held the stale lock is broken, and the critical section runs exactly once at a time.
  rmSync(lock, { recursive: true })
  mkdirSync(lock); writeFileSync(join(lock, 'pid'), '999999')
  let inside = 0
  withLock(dir, () => { inside++; assert.throws(() => withLock(dir, () => { inside++ }, 100), /locked/) })
  assert.equal(inside, 1)
  assert.equal(existsSync(lock), false)
  assert.equal(existsSync(`${lock}.break`), false)
})

test('H16: init, end and recover take the lock; two inits never replace each other\'s run', async () => {
  const { dir } = repo()
  const lock = join(dir, '.start-story', '.lock')
  const env = { ...process.env, STORY_LOOP_LOCK_WAIT: '200' }
  // another process is inside its check-and-create: this init waits, then gives up without writing
  mkdirSync(lock, { recursive: true }); writeFileSync(join(lock, 'pid'), String(process.pid))
  const blocked = spawnSync('node', [LOOP, 'init', 'sc-111'], { cwd: dir, encoding: 'utf8', env })
  assert.equal(blocked.status, 1)
  assert.match(blocked.stderr, /locked by another process/)
  assert.equal(existsSync(join(dir, '.start-story', 'active.json')), false)
  rmSync(lock, { recursive: true })
  // released: of two inits started together exactly one creates its run, the other is told
  const start = story => new Promise(ok => {
    const child = spawn('node', [LOOP, 'init', story], { cwd: dir })
    let err = ''
    child.stderr.on('data', chunk => { err += chunk })
    child.on('close', code => ok({ story, code, err }))
  })
  const both = await Promise.all([start('sc-111'), start('sc-222')])
  const won = both.filter(r => r.code === 0)
  assert.equal(won.length, 1, JSON.stringify(both))
  assert.match(both.find(r => r.code !== 0).err, /another run is active here/)
  assert.equal(load(dir).story, won[0].story)
  // end and recover wait for the lock too
  mkdirSync(lock); writeFileSync(join(lock, 'pid'), String(process.pid))
  for (const verb of ['end', 'recover']) assert.match(spawnSync('node', [LOOP, verb], { cwd: dir, encoding: 'utf8', env }).stderr, /locked by another process/)
  assert.ok(existsSync(join(dir, '.start-story', 'active.json')))
})

test('H20: a corrupt notes file is never read as empty, and recover brings the last good notes back', () => {
  const { dir } = repo()
  withRun(dir)
  const file = join(dir, '.start-story', 'sc-1', 'inbox.json')
  assert.equal(addNote(dir, { kind: 'note', text: 'use a scope' }), 'n1')
  assert.equal(addNote(dir, { kind: 'change', text: 'rename the column' }), 'n2')
  writeFileSync(file, '[{"id":"n1","text":"use a sc') // a write cut off half way
  assert.throws(() => readInbox(dir, load(dir)), /notes file .* is unreadable.*loop\.mjs recover/)
  assert.throws(() => addNote(dir, { kind: 'note', text: 'third' }), /unreadable/)
  assert.throws(() => deliver(dir, 'while working'), /unreadable/)
  assert.equal(cli(dir, 'note', 'done', 'n1', 'did it').status, 1)
  assert.equal(readFileSync(file, 'utf8'), '[{"id":"n1","text":"use a sc', 'nothing overwrote the broken file')
  const recovered = cli(dir, 'recover')
  assert.equal(recovered.status, 0)
  assert.match(recovered.stdout, /only in the broken file/)
  assert.ok(readdirSync(join(dir, '.start-story', 'sc-1')).some(f => f.startsWith('inbox.json.broken-')))
  assert.deepEqual(readInbox(dir, load(dir)).map(n => [n.id, n.text]), [['n1', 'use a scope']])
  assert.equal(addNote(dir, { kind: 'note', text: 'again' }), 'n2')
  assert.match(deliver(dir, 'while working'), /\[n1\].*\[n2\]/s)
  assert.deepEqual(readInbox(dir, { story: 'sc-none' }), []) // missing is still just empty
})

test('H06: mutation results count only with every changed file mutated and every surviving mutant decided', () => {
  const m = { scope: ['a.js', 'b.js'], covered: ['a.js'], outcomes: { 'a.js:1:aaaaaa': 'killed', 'a.js:2:bbbbbb': 'survived', 'a.js:3:cccccc': 'timeout', 'a.js:4:dddddd': 'skipped', 'a.js:5:eeeeee': 'unverified' } }
  assert.match(mutantsProblem(m), /changed source files were not mutated: b\.js/)
  m.dispositions = { 'b.js': 'generated client, covered by contract tests' }
  assert.match(mutantsProblem(m), /4 mutants need a decision: a\.js:2:bbbbbb \(survived\)/)
  Object.assign(m.dispositions, { 'a.js:2:bbbbbb': 'equivalent: both bounds are excluded by the caller', 'a.js:3:cccccc': 'loops forever by design', 'a.js:5:eeeeee': 'checked by hand: parses, test fails on the assertion' })
  assert.match(mutantsProblem(m), /1 mutants need a decision: a\.js:4:dddddd \(skipped\)/)
  m.dispositions['a.js'] = 'budget: the remaining lines are logging'
  assert.equal(mutantsProblem(m), null)
  // 0 killed, 25 survived, 5 not run is not a pass
  const weak = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`a.js:${i}:ffffff`, i < 25 ? 'survived' : 'skipped']))
  assert.match(mutantsProblem({ scope: ['a.js'], covered: ['a.js'], outcomes: weak }), /30 mutants need a decision/)
})

// ---- regressions from the 0.8.0 review -------------------------------------------

test('R5: a passing result must say where it ended, which goal it checked, and match the approved step and case', () => {
  const root = mkdtempSync(join(tmpdir(), 'sl-meta-'))
  const run = { ...newRun('sc-1'), checks: [{ id: 'a', step: 1 }, { id: 'b', step: 2, case: 'mobile' }], checks_revision: 1, environment: ENV }
  run.stages.verify.request = verifyRequest(run, 'tree-a')
  mkdirSync(evidenceDir(root, run), { recursive: true })
  for (const id of ['a', 'b']) writeFileSync(join(evidenceDir(root, run), `${id}.png`), PNG)
  const a = { id: 'a', step: 1, verdict: 'pass', evidence: ['a.png'], ...META }
  const b = { id: 'b', step: 2, case: 'mobile', verdict: 'pass', evidence: ['b.png'], ...META }
  const problem = (...rows) => { writeFileSync(resultsFile(root, run), written(run.stages.verify.request.id, rows)); return verifyProblem(root, run) }
  const without = (row, key) => { const { [key]: _, ...rest } = row; return rest }
  assert.equal(problem(a, b), null)
  // the reviewed reproduction: id, verdict, screenshot and the request envelope, nothing else
  assert.match(problem({ id: 'a', verdict: 'pass', evidence: ['a.png'] }, b), /"a" reports Test Step \(none\); the approved list has it under step 1/)
  assert.match(problem(without(a, 'url'), b), /"a" does not record the URL it ended on/)
  assert.match(problem({ ...a, url: 'the settings page' }, b), /does not record the URL/)
  assert.match(problem(without(a, 'environment'), b), /ran against "\(none\)", not the requested environment "http:\/\/127\.0\.0\.1:3000"/)
  assert.match(problem({ ...a, environment: 'https://staging.example' }, b), /ran against "https:\/\/staging\.example"/)
  assert.match(problem(without(a, 'text'), b), /does not quote the goal it checked/)
  assert.match(problem({ ...a, step: 2 }, b), /"a" reports Test Step 2; the approved list has it under step 1/)
  assert.match(problem(a, { ...b, case: 'desktop' }), /"b" reports case "desktop"; the approved list says "mobile"/)
  assert.match(problem(a, without(b, 'case')), /"b" reports case "\(none\)"/)
  assert.match(problem({ ...a, case: 'mobile' }, b), /"a" reports case "mobile"; the approved list says "\(none\)"/)
  assert.equal(problem({ ...a, environment: 'http://127.0.0.1:3000/' }, b), null, 'a trailing slash is the same environment')
  // the gate says row by row what it accepted, for the board and the diagnostics
  problem(without(a, 'url'), b)
  const report = verifyReport(root, run)
  assert.deepEqual([report.accepted, report.total, report.rows.map(r => r.accepted)], [1, 2, [false, true]])
  // a request made before environments were recorded cannot pass
  const old = { ...run, stages: { ...run.stages, verify: { ...run.stages.verify, request: { ...run.stages.verify.request, environment: null } } } }
  assert.match(verifyProblem(root, old), /names no environment/)
})

test('R5: the environment is recorded before verify starts, and only a linked one is exact-code verification', () => {
  for (const [env, why] of [
    ['{"url":"http://127.0.0.1:3000"}', /needs "kind"/], ['{"kind":"local"}', /needs the base URL/],
    ['{"url":"https://staging.example","kind":"local"}', /not a local address/],
    ['{"url":"https://staging.example","kind":"remote"}', /needs "revision" .* or "unlinked": "human:/],
    ['{"url":"https://staging.example","kind":"remote","unlinked":"it is fine"}', /"unlinked": "human:/],
    ['{"url":"https://staging.example","kind":"remote","revision":"latest"}', /7 to 40 hex/]])
    assert.match(environmentProblem(JSON.parse(env)), why, env)
  const { dir, git, report, requestId } = atVerify()
  update(dir, run => { delete run.environment; return run })
  assert.match(cli(dir, 'start', 'verify').stderr, /record where the browser will test, and what ties it to this code/)
  assert.equal(load(dir).stages.verify.status, 'pending', 'nothing started')
  // a deployment that reports another commit serves other code
  assert.equal(cli(dir, 'put', 'environment', '{"url":"https://pr-7.preview.example","kind":"remote","revision":"0123456789abcdef"}').status, 0)
  assert.match(cli(dir, 'start', 'verify').stderr, /reports revision 0123456789abcdef, but the code under review is .*the browser would test other code/)
  // a deployment nothing ties to this code passes only on the human's word, and is never called exact
  assert.match(cli(dir, 'put', 'environment', '{"url":"https://staging.example","kind":"remote"}').stderr, /needs "revision"/)
  assert.equal(cli(dir, 'put', 'environment', '{"url":"https://staging.example","kind":"remote","unlinked":"human: staging only deploys main; accepted for copy changes"}').status, 0)
  const unlinked = cli(dir, 'start', 'verify')
  assert.match(unlinked.stdout, /link to this code: unlinked/)
  assert.match(unlinked.stdout, /not exact-code verification/)
  report(requestId(unlinked.stdout), { environment: 'https://staging.example', url: 'https://staging.example/page' })
  assert.equal(cli(dir, 'pass', 'verify').status, 0)
  assert.equal(load(dir).stages.verify.provenance, 'unlinked')
  assert.match(cli(dir, 'status').stdout, /environment NOT linked to this code/)
  // the deployment that reports the commit under review, and a local server from this checkout, are linked
  for (const [env, provenance] of [[`{"url":"https://pr-7.preview.example","kind":"remote","revision":"${git('rev-parse', 'HEAD').slice(0, 12)}"}`, 'deployment-revision'],
    ['{"url":"http://app.localhost:3000","kind":"local","server":"bin/dev from this checkout"}', 'local-checkout']]) {
    update(dir, run => { run.stages.verify.status = 'pending'; return run })
    assert.equal(cli(dir, 'put', 'environment', env).status, 0)
    const started = cli(dir, 'start', 'verify')
    const request = load(dir).stages.verify.request
    assert.equal(request.environment.provenance, provenance)
    // results written for the earlier environment are another request's
    assert.match(cli(dir, 'pass', 'verify').stderr, /0 of 1 checks reported/)
    report(requestId(started.stdout), { environment: JSON.parse(env).url, url: `${JSON.parse(env).url}/page` })
    assert.equal(cli(dir, 'pass', 'verify').status, 0)
    assert.equal(load(dir).stages.verify.provenance, provenance)
  }
  assert.deepEqual([load(dir).stages.verify.request.environment.build.tree, load(dir).stages.verify.request.environment.server], [git('rev-parse', 'HEAD^{tree}'), 'bin/dev from this checkout'])
  // the environment changed after verify started: the results no longer say where they ran
  update(dir, run => { run.stages.verify.status = 'running'; run.environment = ENV; return run })
  assert.match(cli(dir, 'pass', 'verify').stderr, /environment changed since verify started/)
})

test('R8: recover checks what a file is, not only that it parses, and restores only a valid backup', () => {
  const state = dir => join(dir, '.start-story', 'active.json')
  const inbox = dir => join(dir, '.start-story', 'sc-1', 'inbox.json')
  const withNotes = () => { const { dir } = repo(); withRun(dir); addNote(dir, { kind: 'note', text: 'first' }); addNote(dir, { kind: 'note', text: 'second' }); return dir }
  // the reviewed reproduction: a valid backup, and {} where the notes were
  let dir = withNotes()
  writeFileSync(inbox(dir), '{}')
  assert.throws(() => readInbox(dir, load(dir)), /unreadable \(not a list of notes\).*loop\.mjs recover/)
  const recovered = cli(dir, 'recover')
  assert.equal(recovered.status, 0, recovered.stderr)
  assert.doesNotMatch(recovered.stdout, /nothing to recover/)
  assert.deepEqual(readInbox(dir, load(dir)).map(n => n.text), ['first'])
  assert.ok(readdirSync(join(dir, '.start-story', 'sc-1')).some(f => f.startsWith('inbox.json.broken-')), 'the broken original is kept')
  // a list whose entries are not notes
  dir = withNotes()
  writeFileSync(inbox(dir), '[1, 2]')
  assert.throws(() => readInbox(dir, load(dir)), /entry 1 is not a note/)
  assert.equal(cli(dir, 'recover').status, 0)
  // cut-off JSON, as before
  dir = withNotes()
  writeFileSync(inbox(dir), '[{"id":"n1","te')
  assert.equal(cli(dir, 'recover').status, 0)
  assert.equal(readInbox(dir, load(dir)).length, 1)
  // a backup that is itself the wrong shape is not restored, and nothing is touched
  dir = withNotes()
  writeFileSync(inbox(dir), '{}'); writeFileSync(`${inbox(dir)}.prev`, '{"also":"wrong"}')
  const refused = cli(dir, 'recover')
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /the notes: .* is unreadable and there is no valid backup .*not a list of notes.*Nothing was changed/)
  assert.equal(readFileSync(inbox(dir), 'utf8'), '{}')
  // no backup at all
  dir = repo().dir; withRun(dir); addNote(dir, { kind: 'note', text: 'only' })
  writeFileSync(inbox(dir), '{}')
  assert.match(cli(dir, 'recover').stderr, /no valid backup .*none was kept/)
  // the run state: valid JSON that is not a run
  dir = repo().dir; withRun(dir); update(dir, r => ({ ...r, title: 'second' }))
  for (const broken of ['{}', '[]', '{"story":"sc-1"}', '{"story":"sc-1","stages":{"contract":{}}}']) {
    writeFileSync(state(dir), broken)
    assert.throws(() => load(dir), /unreadable.*loop\.mjs recover/, broken)
    assert.equal(cli(dir, 'status').status, 1)
    assert.equal(cli(dir, 'recover').status, 0)
    assert.equal(load(dir).story, 'sc-1')
  }
  // a wrong-shaped file never becomes the backup that recover would trust
  writeFileSync(state(dir), '{}')
  save(dir, { ...newRun('sc-1'), title: 'written over a broken file' })
  assert.equal(JSON.parse(readFileSync(join(dir, '.start-story', 'active.prev.json'), 'utf8')).story, 'sc-1')
  // already valid: nothing to do
  assert.match(cli(dir, 'recover').stdout, /nothing to recover/)
})

// ---- 0.10: lane, quality gate, human review, retro and the ledger ---------------------

const QUALITY = fileURLToPath(new URL('../skills/story-loop/scripts/quality.mjs', import.meta.url))
const quality = (cwd, ...args) => spawnSync('node', [QUALITY, ...args], { cwd, encoding: 'utf8' })

test('the lane is signed off with why, the hard decisions and the flag question answered', () => {
  assert.equal(laneProblem(LANE), null)
  assert.equal(laneProblem({ lane: 'heavy', why: 'a new column', hard: ['users.plan is a string enum'], flag: 'plans_v2' }), null)
  for (const [lane, why] of [[undefined, /JSON object/], [{ ...LANE, lane: 'huge' }, /one of: light, standard, heavy/], [{ ...LANE, why: ' ' }, /needs why/],
    [{ ...LANE, hard: undefined }, /needs "hard"/], [{ ...LANE, flag: undefined }, /needs "flag"/], [{ ...LANE, flag: '' }, /needs "flag"/]])
    assert.match(laneProblem(lane), why)
  const { dir } = repo()
  withRun(dir)
  assert.match(cli(dir, 'put', 'lane', '{"lane":"standard"}').stderr, /needs why/)
  assert.equal(cli(dir, 'put', 'lane', JSON.stringify({ ...LANE, lane: 'light' })).status, 0)
  assert.equal(load(dir).lane.lane, 'light')
})

test('slop signals are read from added lines; a skipped test counts only in a test file', () => {
  assert.deepEqual(Object.keys(signalsFor('app/a.rb', [[3, 'x = 1 # rubocop:disable Style/Foo'], [4, '# TODO: for now'], [5, 'it.skip("x")'], [6, 'temporary_value = a * b']])),
    ['app/a.rb:3:lint-disable', 'app/a.rb:4:workaround-comment'])
  assert.deepEqual(Object.keys(signalsFor('spec/a_spec.rb', [[1, "  xit 'works' do"], [2, "  skip 'later'"], [3, "  it 'skips nothing' do"]])),
    ['spec/a_spec.rb:1:skipped-test', 'spec/a_spec.rb:2:skipped-test'])
  assert.deepEqual(Object.keys(signalsFor('src/a.test.ts', [[1, 'describe.only("x", () => {'], [2, '// @ts-expect-error wrong type on purpose']])),
    ['src/a.test.ts:1:skipped-test', 'src/a.test.ts:2:lint-disable'])
})

test('new comments are one signal per file, unless their block links a URL or a tool reads them', () => {
  const flags = bareComments('app/a.rb', [[1, '# frozen_string_literal: true'], [3, '# Loads the user'], [4, '# and its roles'], [6, '  # upstream bug,'], [7, '  # see https://github.com/x/y/issues/1'],
    [9, 'x = 1 # trailing'], [11, '# rubocop:disable Style/Foo'], [13, '"#{name}"'], [15, '# again']])
  assert.deepEqual(Object.keys(flags), ['app/a.rb:bare-comment'])
  assert.match(flags['app/a.rb:bare-comment'].text, /^2 new comments without a URL \(line 3, 15\), e\.g\. # Loads the user$/)
  assert.deepEqual(bareComments('a.css', [[1, '#main { color: red }'], [2, '  --gap: 4px;'], [3, '* { margin: 0 }']]), {})
  assert.deepEqual(bareComments('a.js', [[1, '/* global jQuery */']]), {})
  assert.deepEqual(bareComments('README.md', [[1, '# Title']]), {})
})

test('the quality gate passes only with clean lint and every signal removed or accepted, for this exact code', () => {
  const { dir, git, commit } = repo()
  withRun(dir)
  update(dir, r => { r.stages.contract.status = 'passed'; r.stages.build.status = 'passed'; return r })
  commit('calc.rb', 'def a\n  1 # rubocop:disable Lint/Foo\nend\n')
  assert.equal(cli(dir, 'start', 'quality').status, 0)
  assert.match(cli(dir, 'pass', 'quality').stderr, /no quality results/)
  assert.match(quality(dir).stderr, /name the lint command/)
  // a failing linter is not waved through
  assert.equal(quality(dir, '--lint', 'echo offense; exit 3').status, 1)
  assert.match(cli(dir, 'pass', 'quality').stderr, /lint failed: echo offense; exit 3/)
  // clean lint, one signal: it needs a decision
  assert.match(quality(dir, '--lint', 'true').stdout, /SIGNAL\s+calc\.rb:2:lint-disable/)
  assert.match(cli(dir, 'pass', 'quality').stderr, /1 slop signals need a decision: calc\.rb:2:lint-disable/)
  assert.match(cli(dir, 'quality', 'accept', 'calc.rb:9:nope', 'x').stderr, /not a signal of these results/)
  assert.equal(cli(dir, 'quality', 'accept', 'calc.rb:2:lint-disable', 'the cop misreads this DSL').status, 0)
  // a second run on the same code keeps the reason
  const again = quality(dir, '--lint', 'true')
  assert.equal(again.status, 0)
  assert.match(again.stdout, /accepted\s+calc\.rb:2:lint-disable[\s\S]*quality gate: clean/)
  assert.equal(cli(dir, 'pass', 'quality').status, 0)
  assert.equal(load(dir).stages.quality.tree, git('rev-parse', 'HEAD^{tree}'))
  // a later commit: the gate covered other code
  commit('calc.rb', 'def a\n  2\nend\n')
  assert.deepEqual(staleStages(dir, load(dir)), ['quality'])
  assert.match(passProblem(dir, load(dir), 'quality'), /cover older code/)
  // a reason given for other code is not carried over
  commit('calc.rb', 'def a\n  3 # rubocop:disable Lint/Foo\nend\n')
  assert.equal(quality(dir, '--no-lint', 'no linter for this file type').status, 1)
  assert.deepEqual(load(dir).evidence.quality.dispositions, {})
})

test('tests added in test review are checked by the quality gate then, not found stale at the push', () => {
  const { dir, git, commit } = repo()
  withRun(dir, { lane: { ...LANE, lane: 'light' } })
  update(dir, r => { r.stages.contract.status = 'passed'; r.stages.build.status = 'passed'; return r })
  const lines = n => Array.from({ length: n }, (_, i) => `x${i} = ${i}`).join('\n') + '\n'
  commit('calc.rb', lines(160)) // over the light lane's 150
  assert.equal(cli(dir, 'start', 'quality').status, 0)
  quality(dir, '--lint', 'true')
  assert.equal(cli(dir, 'quality', 'accept', 'size', 'human: accept the size').status, 0)
  assert.equal(cli(dir, 'pass', 'quality').status, 0)
  assert.equal(cli(dir, 'start', 'test_review').status, 0)

  // Test review adds a test for a surviving mutant: the gate has not seen it.
  commit('calc_spec.rb', lines(10))
  update(dir, r => ({ ...r, evidence: { ...r.evidence, mutants: { tree: git('rev-parse', 'HEAD^{tree}'), base: git('merge-base', 'main', 'HEAD'), lane: 'light', scope: [], covered: [], outcomes: { 'calc.rb:1:aaaaaa': 'killed' } } } }))
  assert.match(passProblem(dir, load(dir), 'test_review'), /changed the code after the quality gate; run quality\.mjs again/)

  // One clean run brings the gate up to date, and the human's size yes carries over to the grown diff.
  const again = quality(dir, '--lint', 'true')
  assert.equal(again.status, 0, again.stdout + again.stderr)
  assert.match(again.stdout, /accepted\s+size .*\n[\s\S]*quality gate: clean/)
  assert.match(load(dir).evidence.quality.dispositions.size, /^human: accept the size \(carried from 160 lines\)$/)
  assert.equal(load(dir).stages.quality.tree, git('rev-parse', 'HEAD^{tree}'))
  assert.deepEqual(staleStages(dir, load(dir)), [])
  assert.equal(passProblem(dir, load(dir), 'test_review'), null)

  // Code grown by more than a quarter: the human is asked again, and the gate stays stale until then.
  commit('more.rb', lines(60))
  assert.equal(quality(dir, '--lint', 'true').status, 1)
  assert.equal(load(dir).evidence.quality.dispositions.size, undefined)
  assert.deepEqual(staleStages(dir, load(dir)), ['quality'])
})

test('a story outside the heavy lane that touches what is hard to undo raises the lane signal; re-signing into heavy clears it', () => {
  assert.deepEqual(['db/migrate/20260101_add_plan.rb', 'db/schema.rb', 'lib/auth/token.rb', 'app/controllers/payments_controller.rb', 'app/models/author.rb', 'app/models/user.rb'].map(f => HARD_PATH.test(f)),
    [true, true, true, true, false, false])
  const { dir, commit } = repo()
  withRun(dir)
  update(dir, r => { r.stages.contract.status = 'passed'; r.stages.build.status = 'passed'; return r })
  mkdirSync(join(dir, 'db', 'migrate'), { recursive: true })
  commit('db/migrate/20260101_add_plan.rb', 'add_column :users, :plan, :string\n')
  assert.equal(cli(dir, 'start', 'quality').status, 0)
  const out = quality(dir, '--no-lint', 'no linter here')
  assert.match(out.stdout, /SIGNAL\s+lane\s+the standard lane, but this changes what the lane table calls hard to undo: db\/migrate\/20260101_add_plan\.rb/)
  assert.match(cli(dir, 'pass', 'quality').stderr, /lane \(lane\)/)
  // re-signed into heavy: the gate ran under the old lane, and runs again without the signal
  assert.equal(cli(dir, 'put', 'lane', JSON.stringify({ ...LANE, lane: 'heavy' }), 'human: it adds a column after all').status, 0)
  assert.match(passProblem(dir, load(dir), 'quality'), /ran under the standard lane, the story is now heavy/)
  assert.equal(quality(dir, '--no-lint', 'no linter here').status, 0)
  assert.equal(load(dir).evidence.quality.flags.lane, undefined)
  assert.equal(cli(dir, 'pass', 'quality').status, 0)
})

test('a diff larger than the signed-off lane is a signal that stands with a reason and goes to the human review', () => {
  const { dir, commit } = repo()
  withRun(dir, { lane: { ...LANE, lane: 'light' } })
  commit('big.rb', Array.from({ length: 200 }, (_, i) => `puts ${i}`).join('\n') + '\n')
  commit('Gemfile.lock', 'x\n'.repeat(900)) // generated files do not count
  commit('big_spec.rb','x\n'.repeat(300)) // tests are reported, not budgeted
  const out = quality(dir, '--no-lint', 'no linter here')
  assert.match(out.stdout, /SIGNAL\s+size\s+200 changed lines of code \(\+300 in tests\); the light lane was signed off for 150/)
  assert.match(qualityProblem(load(dir).evidence.quality), /size \(size\)/)
  assert.match(cli(dir, 'quality', 'accept', 'size').stderr, /usage/)
  assert.equal(cli(dir, 'quality', 'accept', 'size', 'over by 50 lines from the drag handles; for the human at review').status, 0)
  assert.equal(qualityProblem(load(dir).evidence.quality), null)
})

test('the review ends on an approval or a merge with every comment from every reviewer settled', () => {
  const run = { ...newRun('sc-1'), pr: 7 }
  assert.match(reviewRoundProblem(run), /Copilot was not asked/)
  run.copilot = { state: 'requested', head: 'abcdef0' }
  assert.match(reviewRoundProblem(run), /Copilot's review of abcdef0 is not in yet/)
  run.copilot = { state: 'reviewed', head: 'abcdef0', review: { id: 9 }, comments: { review: 9, ids: [101] } }
  assert.match(reviewRoundProblem(run), /1 of 1 Copilot comments have no finding/)
  run.findings = [{ id: 'k1', source: 'copilot', comment: 101, severity: 'minor', verdict: 'rejected', note: 'style' }]
  assert.match(reviewRoundProblem(run), /reviewers' comments were not fetched yet/)
  run.human_review = { comments: { ids: ['11', 'review-5'], pr_state: 'OPEN', decision: null } }
  assert.match(reviewRoundProblem(run), /2 of 2 reviewer comments have no finding/)
  run.findings.push({ id: 'h1', source: 'human-review', comment: '11', severity: 'major', verdict: 'fix_requested' },
    { id: 'h2', source: 'human-review', comment: 'review-5', severity: 'question', verdict: 'rejected', note: 'answered in the thread' })
  assert.match(reviewRoundProblem(run), /h1 is fix_requested/)
  run.findings[1] = { ...run.findings[1], verdict: 'fixed', commit: 'abc' }
  assert.match(reviewRoundProblem(run), /was open, not approved when the comments were last fetched[\s\S]*loop\.mjs park/)
  run.human_review.comments.decision = 'CHANGES_REQUESTED'
  assert.match(reviewRoundProblem(run), /\(changes requested\)/)
  run.human_review.comments.decision = 'APPROVED'
  assert.equal(reviewRoundProblem(run), null)
  run.human_review.comments = { ids: ['11', 'review-5'], pr_state: 'MERGED' }
  assert.equal(reviewRoundProblem(run), null)
  // Copilot that never answered is no stop
  assert.equal(reviewRoundProblem({ ...run, copilot: { state: 'timeout' } }), null)
  // the review comes after the report, the retro last and never skipped; only the human ends the review without its reviewers
  const ids = GRAPH.stages.map(s => s.id)
  assert.deepEqual(ids.slice(-3), ['report', 'review', 'retro'])
  const at = done(newRun('sc-1'), ...ids.slice(0, -2))
  assert.equal(current(at), 'review')
  assert.throws(() => move(at, 'skip', 'review', undefined, 'nobody commented'), /human's say-so/)
  assert.throws(() => move(at, 'wait', 'report', 'reviewers', 'x'), /not the current stage|only the review waits on reviewers/)
  const skipped = move(at, 'skip', 'review', undefined, 'human: I take the review from here')
  assert.equal(current(skipped), 'retro')
  assert.throws(() => move(skipped, 'skip', 'retro', undefined, 'human: no time'), /never skipped/)
})

test('a run waiting on its reviewers parks and frees the checkout; continue brings it back', () => {
  const { dir } = repo()
  const at = id => GRAPH.stages.map(s => s.id).indexOf(id)
  const upTo = (r, stage) => { for (const [id, s] of Object.entries(r.stages)) s.status = at(id) < at(stage) ? 'passed' : 'pending'; return r }
  withRun(dir, { owner: { session: 'old', heartbeat: Date.now() }, pr: 7, lessons: [], friction: [] })
  update(dir, r => upTo(r, 'review'))
  assert.equal(cli(dir, 'start', 'review').status, 0)
  assert.match(cli(dir, 'park', 'Anna to review').stderr, /only a review waiting on its reviewers parks/)
  assert.match(cli(dir, 'wait', 'build', 'reviewers', 'x').stderr, /not the current stage/)
  assert.equal(cli(dir, 'wait', 'review', 'reviewers', 'Anna to review').status, 0)
  const parked = cli(dir, 'park', 'Anna to review')
  assert.equal(parked.status, 0, parked.stderr)
  assert.match(parked.stdout, /parked at its review \(Anna to review\); this checkout is free[\s\S]*\/story-loop continue sc-1/)
  assert.ok(!existsSync(join(dir, '.start-story', 'active.json')))
  // the ledger has the parked run at once, not ended and not dropped; its retro's line replaces this one
  assert.deepEqual(readLedger(dir).map(e => [e.story, e.ended, e.parked, e.stage]), [['sc-1', false, true, 'review']])
  assert.match(summary(readLedger(dir)), / · parked /)
  const id = parkedRuns(dir)[0].run.id
  assert.deepEqual(parkedRuns(dir).map(e => [e.story, e.run.parked.why]), [['sc-1', 'Anna to review']])

  // refused: nothing of that story parked, and another run active here
  assert.match(cli(dir, 'continue', 'sc-2').stderr, /no parked run of sc-2 .*parked: sc-1/)
  assert.equal(cli(dir, 'init', 'sc-2').status, 0)
  assert.match(cli(dir, 'continue', 'sc-1').stderr, /another run is active here \(sc-2\).*loop\.mjs worktree sc-1/)
  // with no story named, the active run is the one to continue
  assert.match(cli(dir, 'continue').stdout, /story-loop sc-2/)
  assert.equal(cli(dir, 'end').status, 0)

  // no story named and one run parked: that one comes back, owned by nobody until a session drives it
  writeFileSync(join(dir, '.start-story', 'events.jsonl'), '{"old":1}\n')
  const back = cli(dir, 'continue')
  assert.equal(back.status, 0, back.stderr)
  assert.match(back.stdout, /next: review/)
  const run = load(dir)
  assert.deepEqual([run.id, current(run), run.owner, run.followups, run.parked, run.parks.length], [id, 'review', null, 1, undefined, 1])
  assert.ok(!readdirSync(join(dir, '.start-story', 'sc-1')).some(n => /^run-\d+\.json$/.test(n)), 'the parked record became the active run')
  assert.match(readFileSync(join(dir, '.start-story', 'events.jsonl'), 'utf8'), /sc-1 continues at its review[^\n]*\n$/)
  // run again (a later session), or by its old name: the run is already here
  assert.equal(cli(dir, 'continue', 'sc-1').status, 0)
  assert.equal(cli(dir, 'followup', 'SC-1').status, 0)

  // a reviewer's fix goes back to build; the review then passes on the approval, the retro ends the run once
  assert.equal(cli(dir, 'back', 'review', 'build', 'human: rename the scope').status, 0)
  update(dir, r => upTo(r, 'retro'))
  assert.equal(cli(dir, 'start', 'retro').status, 0)
  assert.match(cli(dir, 'pass', 'retro').stderr, /1 corrections have no lesson: back:1/)
  // a slug the ledger does not know is refused with the known ones, nearest first, unless it is marked new
  const scope = { id: 'l1', pattern: 'scope-name', from: ['back:1'], check: 'review', proposal: 'review aspect: scope names' }
  assert.match(cli(dir, 'put', 'lessons', JSON.stringify([scope])).stderr, /the ledger knows no pattern scope-name; .*"new": true.*no lessons yet/)
  assert.equal(cli(dir, 'put', 'lessons', JSON.stringify([{ ...scope, new: true }])).status, 0)
  const ended = cli(dir, 'pass', 'retro')
  assert.equal(ended.status, 0, ended.stderr)
  assert.match(ended.stdout, /run sc-1 ended/)
  assert.ok(!existsSync(join(dir, '.start-story', 'active.json')))
  assert.deepEqual(readLedger(dir).filter(e => e.story === 'sc-1').map(e => [e.run, e.lessons.length, e.stage]), [[id, 1, null]])
  assert.match(cli(dir, 'continue', 'sc-1').stderr, /no parked run of sc-1/)
  assert.match(cli(dir, 'continue').stderr, /nothing to continue here/)
})

test('with two runs parked, continue asks which; a run archived before 0.30 at its human review comes back at the review', () => {
  const { dir } = repo()
  const old = { ...newRun('sc-3'), schema: 4, pr: 3, stages: Object.fromEntries(['contract', 'build', 'quality', 'second_review', 'test_review', 'verify', 'push', 'copilot_review', 'fix_comments', 'report', 'retro', 'human_review']
    .map(id => [id, { status: id === 'human_review' ? 'pending' : 'passed', rounds: 0, attempt: 1 }])) }
  for (const [story, run] of [['sc-3', old], ['sc-4', { ...old, story: 'sc-4' }]]) {
    mkdirSync(join(dir, '.start-story', story), { recursive: true })
    writeFileSync(join(dir, '.start-story', story, 'run-1.json'), JSON.stringify(run))
  }
  const migrated = migrate(old)
  assert.deepEqual([current(migrated), migrated.stages.retro.status, migrated.stages.retro.attempt, 'human_review' in migrated.stages], ['review', 'pending', 2, false])
  assert.match(cli(dir, 'continue').stderr, /2 runs are parked here; name one: .*loop\.mjs continue sc-\d/)
  const back = cli(dir, 'continue', 'sc-3')
  assert.equal(back.status, 0, back.stderr)
  assert.equal(current(load(dir)), 'review')
})

// A run that reached `stage` (null: every stage done), and the record an ended run leaves behind at `at`.
const ranTo = (stage, patch = {}) => {
  const ids = GRAPH.stages.map(s => s.id)
  return { ...done(newRun('sc-1'), ...ids.slice(0, stage ? ids.indexOf(stage) : ids.length)), ...patch }
}
const recordOf = (dir, run, at, text = JSON.stringify(run)) => {
  const file = join(dir, '.start-story', run.story, `run-${at}.json`)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  return file
}

test('after a run has ended, every command says which run, where it stood and where its record is, from a subdirectory too', () => {
  const dir = realpathSync(repo().dir)
  withRun(dir, { stages: ranTo('review').stages })
  assert.equal(cli(dir, 'end').status, 0)
  const name = readdirSync(join(dir, '.start-story', 'sc-1')).find(n => /^run-\d+\.json$/.test(n))
  const at = new Date(Number(name.slice(4, -5))).toISOString().slice(0, 16)
  const said = `loop: no active story-loop run here. Run sc-1 ended at ${at} UTC, at stage review, PR 7; its record is ${join(dir, '.start-story', 'sc-1', name)}. ` +
    'This is not lost state. If you were driving sc-1, do not investigate, recover or restart it: tell the human in one message that the run ended and what was still open, then end the turn. ' +
    'To start another story: loop.mjs init SC-12345\n'
  mkdirSync(join(dir, 'app', 'models'), { recursive: true })
  for (const [cwd, ...args] of [[dir, 'status'], [dir, 'start', 'review'], [dir, 'await-human'], [join(dir, 'app', 'models'), 'status']]) {
    const r = cli(cwd, ...args)
    assert.deepEqual([r.status, r.stdout, r.stderr], [1, '', said], args.join(' '))
  }
})

test('the ended run named is the newest record of any story; without a PR or an open stage it says so', () => {
  const dir = realpathSync(repo().dir)
  const at = Date.UTC(2027, 0, 2, 10, 11, 12)
  recordOf(dir, ranTo('build', { story: 'sc-1' }), at - 1)
  const file = recordOf(dir, ranTo(null, { story: 'sc-2' }), at)
  recordOf(dir, ranTo('build', { story: 'sc-3' }), at - 2)
  assert.ok(cli(dir, 'status').stderr.includes(`Run sc-2 ended at 2027-01-02T10:11 UTC, with every stage done, no PR yet; its record is ${file}.`))
})

test('no run to name keeps the bare message: never a run, or the newest record is parked or unreadable, whatever older ones say', () => {
  const newest = { 'never a run': null, parked: d => recordOf(d, ranTo('review', { story: 'sc-2', parked: { at: 'x', why: 'Anna' } }), 2), unreadable: d => recordOf(d, { story: 'sc-2' }, 2, '{"story"') }
  for (const [what, write] of Object.entries(newest)) {
    const { dir } = repo()
    if (write) { recordOf(dir, ranTo('review'), 1); write(dir) }
    assert.equal(cli(dir, 'status').stderr, 'loop: no active story-loop run here (loop.mjs init SC-12345)\n', what)
    assert.throws(() => load(dir), { message: `no run state at ${join(dir, '.start-story', 'active.json')} (ENOENT)` }, what)
  }
})

test('the retro names a lesson for every correction, and each run leaves one line in the ledger', () => {
  const { dir } = repo()
  withRun(dir, {
    findings: [{ id: 'r1', source: 'codex', severity: 'major', verdict: 'fixed', commit: 'abc' }, { id: 'r2', source: 'codex', severity: 'nit', verdict: 'rejected', note: 'cosmetic' }],
    history: [{ at: 'x', from: 'second_review', to: 'build', reason: 'empty state missing', evidence: {} }],
    tasks: [{ id: 't1', tier: 'sonnet', status: 'accepted', returns: 1 }, { id: 't2', tier: 'haiku', status: 'accepted' }], friction: [],
  })
  update(dir, r => { for (const s of Object.values(r.stages)) s.status = 'passed'; r.stages.retro.status = 'pending'; return r })
  assert.equal(cli(dir, 'start', 'retro').status, 0)
  assert.match(cli(dir, 'pass', 'retro').stderr, /record what this run taught/)
  const lesson = over => ({ id: 'l1', pattern: 'missing-empty-state', from: ['r1', 'back:1'], check: 'test', proposal: 'request spec for a shelf with no flows', ...over })
  const refused = lessons => { cli(dir, 'put', 'lessons', JSON.stringify(lessons.map(l => ({ ...l, new: true })))); return cli(dir, 'pass', 'retro').stderr }
  assert.match(refused([]), /2 corrections have no lesson: r1, back:1/)
  assert.match(refused([lesson({ pattern: 'Missing Empty State' })]), /needs a pattern/)
  assert.match(refused([lesson({ check: 'vibes' })]), /needs a check \(lint \| type \| test/)
  assert.match(refused([lesson({ proposal: undefined })]), /say what it would be/)
  assert.match(refused([lesson({ check: 'none', proposal: undefined })]), /say why/)
  assert.match(refused([lesson({ from: ['r1'] })]), /1 corrections have no lesson: back:1/)
  // a judgement call no machine can check becomes a rule for the reviewer
  cli(dir, 'put', 'lessons', JSON.stringify([lesson({ check: 'review', proposal: 'review aspect: a removal takes the same lock as publish', new: true })]))
  const passed = cli(dir, 'pass', 'retro')
  assert.equal(passed.status, 0, passed.stderr)
  // the retro ends the run: archived, so its guards hold up nothing after it
  assert.match(passed.stdout, /run sc-1 ended/)
  assert.ok(!existsSync(join(dir, '.start-story', 'active.json')))
  assert.ok(readdirSync(join(dir, '.start-story', 'sc-1')).some(n => /^run-\d+\.json$/.test(n)))
  const [entry] = readLedger(dir)
  assert.deepEqual([entry.story, entry.lane, entry.ended, entry.stage, entry.lessons[0].pattern, entry.backs[0].from, entry.findings['codex:fixed'], entry.tasks['sonnet:returned'], entry.usage],
    ['sc-1', 'standard', false, null, 'missing-empty-state', 'second_review', 1, 1, null])
  assert.match(entry.factory, /^\d+\.\d+\.\d+$/)
  // one line per run, and the ledger outlives the run
  assert.deepEqual(readLedger(dir).map(e => e.ended), [false])
  const text = cli(dir, 'ledger').stdout
  assert.match(text, /1 run · factory versions/)
  assert.match(text, /1×  missing-empty-state  \[review\]  → review aspect: a removal takes the same lock as publish/)
  assert.match(text, /1×  second_review → build/)
  assert.match(text, /sonnet\s+1 \/ 1\n\s+haiku\s+0 \/ 1/)
  assert.match(summary([]), /the ledger is empty/)
  // the contract advisor gets the past lessons alone, not the stats around them
  const lessonsOnly = cli(dir, 'ledger', '--lessons').stdout
  assert.match(lessonsOnly, /1×  missing-empty-state  \[review\]  → review aspect/)
  assert.doesNotMatch(lessonsOnly, /Sent back|Tokens|factory versions/)
  assert.equal(lessons([]), '  no lessons recorded yet')
})

test('token usage is read from the sessions\' transcripts, once per message, under the stage that was running', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sl-usage-'))
  const transcript = join(dir, 's1.jsonl')
  mkdirSync(join(dir, 's1', 'subagents'), { recursive: true })
  const row = (id, ts, model, output) => JSON.stringify({ type: 'assistant', timestamp: ts, message: { id, model, usage: { input_tokens: 1, cache_read_input_tokens: 10, cache_creation_input_tokens: 5, output_tokens: output } } })
  writeFileSync(transcript, [row('m0', '2026-01-01T00:00:00Z', 'fable', 9), // before the run started
    row('m1', '2026-01-01T01:00:10Z', 'fable', 100), row('m1', '2026-01-01T01:00:11Z', 'fable', 100), // one message, written once per content block
    '{"type":"user"}', 'cut off {', row('m2', '2026-01-01T01:10:00Z', 'fable', 7)].join('\n'))
  writeFileSync(join(dir, 's1', 'subagents', 'agent-a.jsonl'), row('m3', '2026-01-01T01:11:00Z', 'opus', 50))
  const run = { started_at: '2026-01-01T01:00:00Z', transcripts: [transcript, join(dir, 'gone.jsonl')] }
  const events = [{ kind: 'stage', verb: 'start', stage: 'build', ts: '2026-01-01T01:00:05Z' }, { kind: 'stage', verb: 'pass', stage: 'build', ts: '2026-01-01T01:04:00Z' },
    { kind: 'stage', verb: 'start', stage: 'verify', ts: '2026-01-01T01:05:00Z' }]
  const u = usage(run, events)
  assert.equal(u.messages, 3)
  assert.deepEqual(u.by_stage.build, { input: 1, cache_write: 5, cache_read: 10, output: 100 })
  assert.equal(u.by_stage.verify.output, 57)
  assert.deepEqual(Object.keys(u.by_model).sort(), ['fable', 'opus'])
  assert.equal(usage({ started_at: 'x' }, []), null)
  // build 116, verify 23 + 66: 89 of 205 tokens went into checking
  assert.match(summary([{ run: 'a', usage: u, lessons: [], backs: [], tasks: {} }]), /Tokens \(1 run with a transcript\): 205 per run, 43% in the stages that check the work/)
})

test('diffs are taken against the remote base: a stale local main does not count other people\'s commits', async () => {
  const { diffBase } = await import('../skills/story-loop/scripts/loop.mjs')
  const { dir, git, commit } = repo({ remote: true })
  const g = (...args) => git(...args)
  assert.equal(diffBase(g, 'main'), 'origin/main')
  assert.equal(diffBase(g, 'origin/main'), 'origin/main')
  // Someone else lands on origin/main; the local main stays behind; the story branch is cut from origin.
  git('checkout', '-q', 'main'); commit('other.txt', 'theirs'); git('push', '-q', 'origin', 'main'); git('reset', '-q', '--hard', 'HEAD~1')
  git('checkout', '-qb', 'feat/two', 'origin/main'); commit('mine.txt', 'mine')
  assert.equal(git('diff', '--name-only', `${diffBase(g, 'main')}...HEAD`), 'mine.txt')
  const { dir: bare, git: g2 } = repo()
  assert.equal(diffBase((...a) => g2(...a), 'main'), 'main', 'no remote: the local branch is the base')
  assert.ok(dir && bare)
})

test('await-human: a waiter in the background ends with the board\'s answer, and a newer waiter replaces an older one', async () => {
  const { dir } = repo()
  withRun(dir)
  const waiter = () => {
    const child = spawn('node', [LOOP, 'await-human'], { cwd: dir, encoding: 'utf8' })
    let out = ''
    child.stdout.on('data', d => { out += d })
    return { child, done: new Promise(ok => child.on('close', code => ok({ code, out }))) }
  }
  const first = waiter()
  await new Promise(ok => setTimeout(ok, 700))
  const second = waiter()
  const replaced = await first.done
  assert.equal(replaced.code, 0)
  assert.match(replaced.out, /a newer waiter took over/)

  update(dir, r => { r.stages.contract = { ...r.stages.contract, status: 'waiting', waiting_on: 'human', reason: 'accept the new size?' }; return r })
  addNote(dir, { kind: 'answer', stage: 'contract', verdict: 'no', text: 'split the story', question: 'accept the new size?' })
  const answered = await second.done
  assert.equal(answered.code, 0)
  assert.match(answered.out, /answer to your question · stage contract\n {2}You asked: "accept the new size\?"\n {2}human: no — split the story/)
  assert.equal(readInbox(dir, load(dir))[0].status, 'delivered', 'handed over once; the hook does not hand it again')
  assert.match(cli(dir, 'await-human', '--minutes', '0').stderr, /--minutes needs a positive number/)
})

test('await-human: a waiter whose run ends says so about its own run, also when another run took the checkout; a parked one is not called ended', async () => {
  const waiting = async () => {
    const dir = realpathSync(repo().dir)
    const run = withRun(dir, { stages: ranTo('review').stages })
    const child = spawn('node', [LOOP, 'await-human'], { cwd: dir })
    let out = '', err = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err += d })
    const ended = new Promise(ok => child.on('close', code => ok([code, out, err])))
    // The pid file is written after the waiter has read its run, so whatever happens next happens to that run.
    while (child.exitCode === null && !existsSync(join(dir, '.start-story', 'sc-1', 'waiter.pid'))) await new Promise(ok => setTimeout(ok, 20))
    return { dir, run, ended }
  }
  // Another run takes the checkout in one rename: the waiter never sees it without an active run.
  const replace = (dir, run, at) => {
    const file = recordOf(dir, run, at)
    writeFileSync(join(dir, 'next.json'), JSON.stringify(newRun('sc-2')))
    renameSync(join(dir, 'next.json'), join(dir, '.start-story', 'active.json'))
    return file
  }
  const [gone, taken, parked] = await Promise.all([waiting(), waiting(), waiting()])
  const at = Date.UTC(2027, 0, 2, 10, 11)
  assert.equal(cli(gone.dir, 'end').status, 0)
  // A later run of the same story is newer and is not the one waited for.
  recordOf(taken.dir, ranTo('build', { pr: 99 }), at + 1)
  const file = replace(taken.dir, taken.run, at)
  replace(parked.dir, { ...parked.run, parked: { at: 'x', why: 'Anna' } }, at)

  const [code, out, err] = await gone.ended
  assert.deepEqual([code, out], [1, ''])
  assert.ok(err.startsWith(`loop: no run state at ${join(gone.dir, '.start-story', 'active.json')} (ENOENT). Run sc-1 ended at `), err)
  assert.match(err, /UTC, at stage review, PR 7; its record is .*then end the turn\.\n$/)
  const own = await taken.ended
  assert.deepEqual([own[0], own[2]], [0, ''])
  assert.ok(own[1].startsWith(`the run ended; nothing to wait for. Run sc-1 ended at 2027-01-02T10:11 UTC, at stage review, PR 7; its record is ${file}. This is not lost state.`), own[1])
  assert.deepEqual(await parked.ended, [0, 'the run ended; nothing to wait for\n', ''])
})

test('a later attempt keeps its browser passes only when nothing but tests changed', () => {
  const checks = [{ id: 'a', step: 1 }, { id: 'b', step: 2 }, { id: 'c', step: 3 }]
  const prior = { checks_revision: 1, environment: ENV.url, results: [{ id: 'a' }, { id: 'b' }] }
  const tasks = [{ files: ['app/x.js'], steps: [1] }, { files: ['app/y.js'], steps: [2] }, { files: ['config/z.yml'] }]
  const plan = delta => verifyCarry({ checks, checksRevision: 1, environment: ENV.url, prior, delta, tasks })
  // y.js is mapped to step 2 only, but a mapping is intent, not proof: every check runs again
  assert.deepEqual([plan(['app/y.js']).carry, plan(['app/y.js']).rerun], [[], ['a', 'b', 'c']])
  // only tests changed: every earlier pass stands
  assert.deepEqual(plan(['spec/y_spec.rb', 'app/frontends/y.test.ts']).carry, ['a', 'b'])
  // code no task maps to a step, a task without steps, or no comparable diff: everything runs
  for (const delta of [['app/other.rb'], ['config/z.yml'], null]) assert.deepEqual(plan(delta).carry, [], String(delta))
  // another check list or environment: everything runs
  assert.deepEqual(verifyCarry({ checks, checksRevision: 2, environment: ENV.url, prior, delta: [], tasks }).carry, [])
  assert.deepEqual(verifyCarry({ checks, checksRevision: 1, environment: 'http://127.0.0.1:4000', prior, delta: [], tasks }).carry, [])
})

test('a later review covers what changed since the last one when that is small, whoever sent the round back; anything else is full and blind', () => {
  const findings = [{ id: 'r1', file: 'app/x.rb:12', verdict: 'fixed', commit: 'abc1234' }, { id: 'r2', file: 'app/old.rb', verdict: 'fixed', commit: 'fff0000' }, { id: 'r3', verdict: 'rejected', file: 'app/y.rb' }]
  const delta = (files, lines = 10) => ({ files, lines, commits: ['abc1234deadbeef'] })
  const scope = (d, f = findings) => reviewScope({ prior: { commit: 'p1' }, delta: d, branchLines: 100, findings: f })
  assert.deepEqual(scope(delta(['app/x.rb', 'spec/x_spec.rb'])), { scope: 'delta', since: 'p1', confirm: ['r1'], why: 'the change since the last review is 10 of 100 lines; it closes r1' })
  // code no finding named (a round sent back by verify or the mutants) is reviewed as new code, in the delta
  assert.deepEqual(scope(delta(['app/x.rb', 'app/y.rb'])), { scope: 'delta', since: 'p1', confirm: ['r1'], why: 'the change since the last review is 10 of 100 lines; it closes r1' })
  assert.deepEqual(scope(delta(['app/old.rb']), [findings[2]]), { scope: 'delta', since: 'p1', confirm: [], why: 'the change since the last review is 10 of 100 lines' })
  // a change past a quarter of the branch, no prior review, no comparable commit
  assert.equal(scope(delta(['app/x.rb'], 26)).scope, 'full')
  assert.equal(reviewScope({ delta: delta(['app/x.rb']), branchLines: 100, findings }).scope, 'full')
  assert.equal(scope(null).scope, 'full')
})

test('verify carries over earlier passes when the fix changed only tests, and refuses a forged carry', () => {
  const r = repo()
  const { dir, commit } = r
  commit('x.js', 'one'); commit('y.js', 'one')
  withRun(dir, { checks: [{ id: 'a', step: 1 }, { id: 'b', step: 2 }], checks_revision: 1, browser: 'chrome', environment: ENV,
    tasks: [{ id: 't1', status: 'accepted', files: ['x.js'], steps: [1] }, { id: 't2', status: 'accepted', files: ['y.js'], steps: [2] }] })
  const toVerify = () => update(dir, run => { for (const id of ['contract', 'build', 'quality', 'test_review']) run.stages[id].status = 'passed'; return run })
  const shot = name => { const run = load(dir); mkdirSync(evidenceDir(dir, run), { recursive: true }); writeFileSync(join(evidenceDir(dir, run), name), PNG) }
  const row = (id, step, extra = {}) => ({ id, step, verdict: 'pass', evidence: [`${id}.png`], ...META, ...extra })
  toVerify()
  const first = cli(dir, 'start', 'verify').stdout.match(/verify request: (\S+)/)[1]
  shot('a.png'); shot('b.png')
  writeFileSync(resultsFile(dir, load(dir)), written(first, [row('a', 1), row('b', 2, { verdict: 'fail' })]))
  assert.equal(cli(dir, 'back', 'verify', 'build', 'b fails').status, 0)
  // the fix only adds a test
  commit('y.test.js', 'two')
  toVerify()
  const out = cli(dir, 'start', 'verify').stdout
  assert.match(out, /carried over from the last attempt: a/)
  assert.match(out, /the browser checks: b {2}\(only tests changed\)/)
  const second = out.match(/verify request: (\S+)/)[1]
  const kept = JSON.parse(readFileSync(resultsFile(dir, load(dir)), 'utf8'))
  assert.deepEqual([kept.request, kept.results.map(x => x.id), existsSync(join(evidenceDir(dir, load(dir)), 'a.png'))], [second, ['a'], true])
  // a carry the plan did not grant is refused
  shot('b.png')
  writeFileSync(resultsFile(dir, load(dir)), written(second, [...kept.results, row('b', 2, { carried: { from: first } })]))
  assert.match(cli(dir, 'pass', 'verify').stderr, /"b" is marked carried over, but this attempt runs it again/)
  writeFileSync(resultsFile(dir, load(dir)), written(second, [...kept.results, row('b', 2)]))
  assert.equal(cli(dir, 'pass', 'verify').status, 0)
})

test('a check with a Figma frame or a prototype passes only when the page was compared with that design and matches', () => {
  const FIGMA = 'https://www.figma.com/design/AbC123/Shop?node-id=12-34&t=x'
  assert.deepEqual(figmaRef(FIGMA), { key: 'AbC123', node: '12:34' })
  for (const url of ['https://www.figma.com/design/AbC123/Shop', 'https://evil.example/design/AbC123?node-id=1-2', 'nope']) assert.equal(figmaRef(url), null, url)
  assert.match(checksProblem([{ id: 'a', step: 1, design: { kind: 'figma', url: 'https://www.figma.com/design/AbC123/Shop' } }]), /link to one frame/)
  assert.match(checksProblem([{ id: 'a', step: 1, design: { kind: 'sketch', url: FIGMA } }]), /design is/)
  assert.equal(checksProblem([{ id: 'a', step: 1, design: { kind: 'figma', url: FIGMA } }, { id: 'b', step: 1, design: { kind: 'prototype', url: 'https://proto.example/x' } }]), null)

  const root = mkdtempSync(join(tmpdir(), 'sl-design-'))
  const run = { ...newRun('sc-1'), checks: [{ id: 'a', step: 1, design: { kind: 'figma', url: FIGMA } }, { id: 'b', step: 1, design: { kind: 'prototype', url: 'https://proto.example/x' } }], checks_revision: 1, environment: ENV }
  run.stages.verify.request = verifyRequest(run, 'tree-a')
  mkdirSync(evidenceDir(root, run), { recursive: true })
  for (const f of ['a.png', 'b.png', 'b-design.png']) writeFileSync(join(evidenceDir(root, run), f), PNG)
  const a = design => ({ id: 'a', step: 1, verdict: 'pass', evidence: ['a.png'], ...META, ...(design && { design }) })
  const b = { id: 'b', step: 1, verdict: 'pass', evidence: ['b.png', 'b-design.png'], ...META, design: { reference: 'b-design.png', verdict: 'match' } }
  const problem = rowA => { writeFileSync(resultsFile(root, run), written(run.stages.verify.request.id, [rowA, b])); return verifyProblem(root, run) }
  assert.match(problem(a()), /reports no comparison/)
  assert.match(problem(a({ reference: 'figma:AbC123:1:1', verdict: 'match' })), /must compare with Figma frame figma:AbC123:12:34/)
  assert.match(problem(a({ reference: 'figma:AbC123:12:34', verdict: 'deviates', note: 'button is blue, design says green' })), /deviates from the design: button is blue/)
  assert.equal(problem(a({ reference: 'figma:AbC123:12:34', verdict: 'deviates', accepted: 'human: green comes with the brand refresh' })), null)
  assert.equal(problem(a({ reference: 'figma:AbC123:12:34', verdict: 'match' })), null)
  // a prototype capture must be kept as a screenshot of the check
  writeFileSync(resultsFile(root, run), written(run.stages.verify.request.id, [a({ reference: 'figma:AbC123:12:34', verdict: 'match' }), { ...b, evidence: ['b.png'] }]))
  assert.match(verifyProblem(root, run), /prototype capture/)
})

test('the second review, test review and verify run side by side; push waits for all three', () => {
  let run = done(newRun('sc-1'), 'contract', 'build', 'quality')
  assert.deepEqual(active(run), ['second_review', 'test_review', 'verify'])
  run = move(move(run, 'start', 'verify'), 'start', 'second_review')
  assert.throws(() => move(run, 'start', 'push'), /not the current stage/)
  run = done(run, 'test_review')
  run = move(run, 'pass', 'second_review')
  assert.deepEqual(active(run), ['verify'])
  run = move(run, 'pass', 'verify')
  assert.equal(current(run), 'push')
  // any of them sends the whole group back with build
  run = done(newRun('sc-1'), 'contract', 'build', 'quality', 'test_review')
  run = move(move(run, 'start', 'second_review'), 'back', 'second_review', 'build', 'a defect')
  assert.deepEqual(['test_review', 'verify', 'second_review'].map(s => run.stages[s].status), ['pending', 'pending', 'pending'])
  // the stop gate lets go only when every stage that may run is waiting or blocked
  run = done(newRun('sc-1'), 'contract', 'build', 'quality')
  run = move(move(run, 'start', 'test_review'), 'wait', 'test_review', 'background', 'mutants')
  assert.match(stopReason(run), /stage "second_review" is pending/)
})

test('between the contract and the human review the loop waits on the human only for what is critical', () => {
  let run = move(newRun('sc-1'), 'start', 'contract')
  assert.equal(move(run, 'wait', 'contract', 'human', 'sign-off').stages.contract.waiting_on, 'human')
  run = move(done(run, 'contract', 'build'), 'start', 'quality')
  assert.throws(() => move(run, 'wait', 'quality', 'human', 'accept the size?'), /does not wait on the human.*park/)
  assert.equal(move(run, 'wait', 'quality', 'human', 'critical: the remote moved').stages.quality.status, 'waiting')
  assert.equal(move(run, 'wait', 'quality', 'background', 'lint').stages.quality.waiting_on, 'background')
})

test('one finding changes without restating the list, and a partial list never drops recorded ones', () => {
  const { dir, commit } = repo()
  const fix = commit('b.txt', 'fix')
  withRun(dir, { findings: [{ id: 'r1', severity: 'major', verdict: 'open' }, { id: 'r2', severity: 'minor', verdict: 'open' }] })
  assert.match(cli(dir, 'put', 'findings', '[{"id":"r1","severity":"major","verdict":"fixed","commit":"abc"}]').stderr, /leaves out recorded findings \(r2\)/)
  assert.equal(cli(dir, 'finding', 'r2', 'parked', 'a scope question for the human').status, 0)
  // A fix is a commit on this branch: not one that does not exist, nor one the base already has.
  assert.match(cli(dir, 'finding', 'r1', 'fixed', '--commit', 'deadbeef').stderr, /no commit "deadbeef"/)
  assert.match(cli(dir, 'finding', 'r1', 'fixed', '--commit', 'main').stderr, /already on the base branch/)
  assert.equal(cli(dir, 'finding', 'r1', 'fixed', '--commit', fix).status, 0)
  assert.deepEqual(load(dir).findings.map(f => [f.id, f.verdict, f.note ?? f.commit]), [['r1', 'fixed', fix], ['r2', 'parked', 'a scope question for the human']])
  assert.match(cli(dir, 'finding', 'r9', 'fixed').stderr, /no finding "r9"/)
  assert.equal(cli(dir, 'put', 'findings', '[]', '--replace').status, 0)
  // tasks carry the build round they were recorded in
  assert.equal(cli(dir, 'put', 'tasks', '[{"id":"t1","status":"accepted"}]').status, 0)
  assert.equal(load(dir).tasks[0].attempt, 1)
})

test('batch records several findings and puts in one call, in order, and says where a refusal stopped it', () => {
  const { dir, commit } = repo()
  const fix = commit('b.txt', 'fix')
  withRun(dir, { findings: [{ id: 'r1', severity: 'major', verdict: 'open' }, { id: 'r2', severity: 'minor', verdict: 'open' }, { id: 'r3', severity: 'minor', verdict: 'open' }] })
  const ok = cli(dir, 'batch', JSON.stringify([['finding', 'r1', 'fixed', '--commit', fix], ['finding', 'r2', 'parked', 'a scope question'], ['put', 'tasks', '[{"id":"t1","status":"accepted"}]']]))
  assert.equal(ok.status, 0, ok.stderr)
  assert.match(ok.stdout, /3 of 3 recorded/)
  assert.deepEqual(load(dir).findings.map(f => f.verdict), ['fixed', 'parked', 'open'])
  assert.equal(load(dir).tasks[0].id, 't1')
  // A refusal stops the batch: what came before it stands, what follows does not run, and the output names each.
  const half = cli(dir, 'batch', JSON.stringify([['finding', 'r3', 'parked', 'later'], ['finding', 'r9', 'fixed'], ['note', 'done', 'n1', 'x']]))
  assert.equal(half.status, 1)
  assert.match(half.stderr, /1 of 3 recorded.*\n.*op 2 \(finding r9\) refused: no finding "r9"[\s\S]*not run: op 3 \(note done\)/)
  assert.equal(load(dir).findings[2].verdict, 'parked')
  // Stage moves stay one per call, and nothing runs when one is in the list.
  const move = cli(dir, 'batch', JSON.stringify([['finding', 'r1', 'parked', 'x'], ['pass', 'build', 'done']]))
  assert.match(move.stderr, /batch takes finding, put, task, note, review, angles, checks, quality, mutant; "pass" is its own call/)
  assert.equal(load(dir).findings[0].verdict, 'fixed')
  assert.match(cli(dir, 'batch', 'not json').stderr, /usage: loop\.mjs batch/)
  // Accepts and the check list batch too: each is refused or taken by its own rules, not turned away by the batch.
  assert.match(cli(dir, 'batch', JSON.stringify([['mutant', 'accept', 'm1', 'equivalent'], ['quality', 'accept', 'size', 'x']])).stderr, /0 of 2 recorded\n.*refused: no mutation results yet/)
})

test('a browser pass stands when only tests were committed since, a review does not, and a resumed review keeps its answer', () => {
  const { dir, commit, report, requestId } = atVerify()
  const req = requestId(cli(dir, 'start', 'verify').stdout)
  report(req)
  commit('a_spec.rb', 'it { }\n')
  writeFileSync(join(dir, 'b_spec.rb'), 'uncommitted test\n')
  assert.equal(cli(dir, 'pass', 'verify').status, 0, cli(dir, 'pass', 'verify').stderr)
  const reviewId = cli(dir, 'start', 'second_review').stdout.match(/review request: (\S+)/)[1]
  const answerFor = (request, reviewer, angle) => {
    const file = join(dir, '..', `${reviewer}-${request}.json`)
    writeFileSync(file, JSON.stringify({ schema: REVIEW_SCHEMA, request, angles: [{ angle, status: 'complete', findings: [] }] }))
    return cli(dir, 'review', reviewer, file, '--request', request)
  }
  assert.equal(answerFor(reviewId, 'codex', 'adversarial').status, 0)
  assert.equal(answerFor(reviewId, 'angle-standards', 'standards').status, 0)
  // a resume on the same code keeps the request and the answer on record
  assert.equal(cli(dir, 'wait', 'second_review', 'background', 'advisor triage').status, 0)
  assert.equal(cli(dir, 'start', 'second_review').stdout.match(/review request: (\S+)/)[1], reviewId)
  // tests are code: committed tests need their own (delta) review
  commit('b_spec.rb', 'it { }\n')
  assert.match(cli(dir, 'pass', 'second_review', 'nothing found').stderr, /code changed since this review was requested/)
  const again = cli(dir, 'start', 'second_review').stdout
  const deltaId = again.match(/review request: (\S+)/)[1]
  assert.notEqual(deltaId, reviewId)
  assert.match(again, /review scope: delta .*only tests changed/)
  writeFileSync(join(dir, '..', `delta-${deltaId}.json`), JSON.stringify({ schema: REVIEW_SCHEMA, request: deltaId, angles: [{ angle: 'delta', status: 'complete', findings: [] }] }))
  assert.equal(cli(dir, 'review', 'codex', join(dir, '..', `delta-${deltaId}.json`), '--request', deltaId).status, 0)
  assert.equal(answerFor(deltaId, 'angle-standards', 'standards').status, 0)
  const passed = cli(dir, 'pass', 'second_review', 'nothing found')
  assert.equal(passed.status, 0, passed.stderr)
  // a code change is new code: a new request
  const codeStale = () => staleStages(dir, load(dir)).filter(s => ['verify', 'second_review'].includes(s))
  assert.deepEqual(codeStale(), [])
  commit('a.txt', 'code')
  assert.deepEqual(codeStale(), ['verify', 'second_review'])
})

test('a fix round reruns every browser check, whatever steps its tasks name', () => {
  const checks = [{ id: 'a', step: 1 }, { id: 'b', step: 2 }, { id: 'c', step: 3 }]
  const prior = { checks_revision: 1, environment: ENV.url, results: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }
  const tasks = [{ id: 't1', files: ['app/x.tsx'], steps: [1, 2, 3], attempt: 1 }, { id: 't9', files: ['app/x.tsx'], steps: [2], attempt: 2 }]
  const plan = attempt => verifyCarry({ checks, checksRevision: 1, environment: ENV.url, prior, delta: ['app/x.tsx'], tasks, attempt })
  // a shared file the fix task maps to step 2 still serves steps 1 and 3
  assert.deepEqual(plan(2).rerun, ['a', 'b', 'c'])
  assert.deepEqual(plan(3).rerun, ['a', 'b', 'c'])
})

test('a checkout nested inside the run\'s checkout is not part of the run', () => {
  const root = mkdtempSync(join(tmpdir(), 'sl-nest-'))
  mkdirSync(join(root, '.start-story'))
  writeFileSync(join(root, '.start-story', 'active.json'), '{}')
  mkdirSync(join(root, 'wt', 'app'), { recursive: true })
  writeFileSync(join(root, 'wt', '.git'), 'gitdir: elsewhere\n')
  assert.equal(findRoot(join(root, 'wt', 'app')), null)
  assert.equal(findRoot(join(root, 'lib')), root)
})

// ---- 0.18: a lesson whose check landed is marked handled ------------------------------
test('a handled lesson says where its check landed, and a run after that date that hits it again is flagged', () => {
  const { dir } = repo()
  const file = ledgerFile(dir)
  mkdirSync(dirname(file), { recursive: true })
  const line = (run, started_at, pattern) => JSON.stringify({ run, story: `sc-${run}`, started_at, lessons: [{ id: 'l1', pattern, check: 'lint', proposal: 'a rule' }] })
  writeFileSync(file, [line('1', '2026-01-01T00:00:00Z', 'hardcoded-path'), line('2', '2026-02-01T00:00:00Z', 'empty-state')].join('\n') + '\n')
  // only a pattern the ledger knows can be handled: a typo would hide the next recurrence
  assert.match(cli(dir, 'handled', 'hardcoded-pth', 'PR #9').stderr, /no lesson in the ledger has the pattern hardcoded-pth/)
  assert.match(cli(dir, 'handled', 'hardcoded-path').stderr, /say where the check landed/)
  const marked = cli(dir, 'handled', 'hardcoded-path', 'PR #9')
  assert.equal(marked.status, 0, marked.stderr)
  assert.equal(readHandled(dir)['hardcoded-path'].by, 'PR #9')
  assert.match(cli(dir, 'ledger', '--lessons').stdout, /hardcoded-path  \[lint\].*\n\s+✓ check landed \d{4}-\d\d-\d\d \(PR #9\)/)
  assert.doesNotMatch(cli(dir, 'ledger', '--lessons').stdout, /came back/)
  // a run that started after the check landed and still hit the pattern: the check did not hold
  const handled = { 'hardcoded-path': { at: '2026-01-15T00:00:00Z', by: 'PR #9' } }
  const entries = [JSON.parse(line('1', '2026-01-01T00:00:00Z', 'hardcoded-path')), JSON.parse(line('3', '2026-03-01T00:00:00Z', 'hardcoded-path'))]
  assert.match(lessons(entries, handled), /✓ check landed 2026-01-15 \(PR #9\)\n\s+⚠ came back after its check landed: sc-3/)
  assert.match(summary(entries, handled), /⚠ came back after its check landed: sc-3/)
  // a broken file is said, never read as "nothing handled" and overwritten
  writeFileSync(join(dirname(file), 'handled.json'), '{ cut off')
  assert.match(cli(dir, 'handled', 'empty-state', 'PR #10').stderr, /handled\.json cannot be read/)
  assert.equal(readFileSync(join(dirname(file), 'handled.json'), 'utf8'), '{ cut off')
})

test('story_url is a web link only: the board links the title to it', () => {
  const { dir } = repo()
  withRun(dir)
  assert.match(cli(dir, 'put', 'story_url', 'javascript:alert(1)').stderr, /story_url is the story's web link/)
  assert.equal(cli(dir, 'put', 'story_url', 'https://app.shortcut.com/acme/story/1').status, 0)
  assert.equal(load(dir).story_url, 'https://app.shortcut.com/acme/story/1')
})

test('the contract passes only on a sign-off that was put to the human and matches the run', () => {
  const { dir } = repo()
  withRun(dir)
  save(dir, { ...load(dir), signoff: undefined })
  cli(dir, 'start', 'contract')
  assert.match(cli(dir, 'pass', 'contract').stderr, /no sign-off on record/)
  save(dir, { ...load(dir), signoff: { revision: 2, asked: 1 } })
  assert.match(cli(dir, 'pass', 'contract').stderr, /version 2 was never put to the human/)
  // Asked is not approved: the human's yes to this version has to be on record.
  save(dir, { ...load(dir), signoff: { revision: 2, asked: 2 }, base: 'release' })
  assert.match(cli(dir, 'pass', 'contract').stderr, /version 2 has no approval on record/)
  assert.match(cli(dir, 'signoff', '--approved', 'looks fine to me').stderr, /human: <their words>/)
  assert.equal(cli(dir, 'signoff', '--approved', 'human: yes, build it').status, 0)
  assert.equal(load(dir).signoff.approved.revision, 2)
  assert.match(cli(dir, 'pass', 'contract').stderr, /base "release", signed "main"/)
  save(dir, { ...load(dir), base: 'main' })
  assert.equal(cli(dir, 'pass', 'contract').status, 0)
  assert.deepEqual([load(dir).signoff.approval.via, load(dir).signoff.approval.words], ['chat', 'human: yes, build it'], 'the run keeps how the plan was approved')
})

test('the board\'s answer decides the sign-off version it was given for, and a no is not overruled from the chat', () => {
  const { dir } = repo()
  withRun(dir, { signoff: { revision: 2, asked: 2 } })
  cli(dir, 'start', 'contract')
  const key = runKey(load(dir))
  addNote(dir, { kind: 'answer', stage: 'contract', verdict: 'yes', run: key, signoff: 1 }) // their yes to an earlier version
  addNote(dir, { kind: 'answer', stage: 'contract', verdict: 'yes', run: 'another-run', signoff: 2 })
  assert.match(cli(dir, 'pass', 'contract').stderr, /version 2 has no approval on record/)
  addNote(dir, { kind: 'answer', stage: 'contract', verdict: 'no', text: 'split it', run: key, signoff: 2 })
  assert.match(cli(dir, 'pass', 'contract').stderr, /asked for changes to sign-off version 2/)
  assert.match(cli(dir, 'signoff', '--approved', 'human: fine, go').stderr, /does not overrule/)
  assert.equal(load(dir).signoff.approved, undefined)
  addNote(dir, { kind: 'answer', stage: 'contract', verdict: 'yes', run: key, signoff: 2 }) // the newest answer on the board decides
  assert.equal(cli(dir, 'pass', 'contract').status, 0)
  assert.equal(load(dir).signoff.approval.via, 'board')
})

test('a chat approval is refused for a version the human was never asked about', () => {
  const { dir } = repo()
  withRun(dir, { signoff: { revision: 3, asked: 2 } })
  cli(dir, 'start', 'contract')
  assert.match(cli(dir, 'signoff', '--approved', 'human: yes').stderr, /version 3 was not put to the human yet/)
})

test('waiting on the human at the contract records which sign-off version they were asked about', () => {
  const run = move(move({ ...newRun('sc-1'), signoff: { revision: 3 } }, 'start', 'contract'), 'wait', 'contract', 'human', 'sign-off, version 3')
  assert.equal(run.signoff.asked, 3)
})

test('after the sign-off, the contract does not shrink on the agent\'s word', () => {
  const { dir } = repo()
  withRun(dir, { checks: [{ id: '1-desktop', step: 1, case: 'desktop' }, { id: '1-mobile', step: 1, case: 'mobile' }] })
  update(dir, r => { r.stages.contract.status = 'passed'; return r })
  const one = '[{"id":"1-desktop","step":1,"case":"desktop"}]'
  assert.match(cli(dir, 'checks', 'set', one).stderr, /dropping approved checks \(1-mobile\) needs the human's word/)
  assert.equal(cli(dir, 'checks', 'set', one, 'human: mobile is out of scope').status, 0)
  assert.match(cli(dir, 'put', 'lane', JSON.stringify({ ...LANE, lane: 'light' })).stderr, /from the standard lane to light/)
  assert.equal(cli(dir, 'put', 'lane', JSON.stringify({ ...LANE, lane: 'light' }), 'human: it is copy only').status, 0)
})

test('a skip that hides work on record, or work the gate can still do, is refused', () => {
  const { dir, commit } = repo()
  commit('app.js', 'export const f = () => 1\n')
  withRun(dir)
  update(dir, r => { for (const id of ['contract', 'build', 'quality']) r.stages[id].status = 'passed'; return r })
  assert.match(cli(dir, 'skip', 'test_review', 'noisy').stderr, /changes source files the mutants run on \(app\.js\)/)
  assert.equal(cli(dir, 'skip', 'test_review', 'human: they will review the tests themselves').status, 0)
})

test('a duplicate gives its canonical finding the graver severity, so a blocker cannot be parked through it', () => {
  const { dir } = repo()
  withRun(dir, { findings: [{ id: 'r1', severity: 'blocker', verdict: 'open' }, { id: 'r2', severity: 'nit', verdict: 'parked', note: 'later' }] })
  assert.equal(cli(dir, 'finding', 'r1', 'duplicate', '--of', 'r2').status, 0)
  assert.equal(load(dir).findings.find(f => f.id === 'r2').severity, 'blocker')
})

test('a base that does not resolve keeps no gate green, and put keeps names as typed', () => {
  const { dir } = repo()
  withRun(dir)
  assert.match(cli(dir, 'put', 'base', 'release/2.0').stderr, /does not resolve here/)
  const git = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' })
  git('branch', '7.0', 'main')
  assert.equal(cli(dir, 'put', 'base', '7.0').status, 0)
  assert.equal(load(dir).base, '7.0')
  assert.equal(cli(dir, 'put', 'title', '404').status, 0)
  assert.equal(load(dir).title, '404')
  const run = { ...load(dir), base: 'gone' }
  run.stages.quality.status = 'passed'
  assert.match(gateProblems(dir, run).quality, /does not resolve here/)
})

test('one test-file rule: spec and test directories at a root or package root, never app code in a folder named tests', () => {
  for (const f of ['spec/a_spec.rb', 'spec/support/x.rb', 'packages/ui/test/a.js', 'src/__tests__/a.ts', 'app/x.test.tsx', 'test/models/user_test.rb']) assert.ok(isTestFile(f), f)
  for (const f of ['app/views/tests/show.html.erb', 'app/models/test.rb', 'lib/tests/helper.rb', 'app/controllers/spec/x.rb']) assert.ok(!isTestFile(f), f)
})

test('git output keeps its leading spaces and is not capped at 1 MB', () => {
  const { dir, commit } = repo()
  commit('big.txt', 'x'.repeat(1_500_000))
  writeFileSync(join(dir, 'a.txt'), 'changed but not staged')
  const git = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' })
  assert.equal(git('status', '--porcelain').stdout.trimEnd().split('\n')[0], ' M a.txt')
  assert.match(dirtyOf(dir), /^ M a\.txt/)
  assert.equal(gitIn(dir)('show', 'HEAD:big.txt').length, 1_500_000)
})

test('a reopen is not a round back: the retro asks no lesson for it and the ledger keeps only real rounds', () => {
  const run = { ...newRun('sc-1'), findings: [], history: [{ reopened: 'verify', attempt: 1, reason: 'list changed' }, { from: 'second_review', to: 'build', reason: 'r1' }] }
  assert.match(lessonsProblem({ ...run, lessons: [], friction: [] }) ?? '', /back:1/)
  // a human reviewer's comment needs a lesson whatever its verdict; another source's rejected finding does not
  const reviewed = { ...run, history: [], friction: [], findings: [{ id: 'h1', source: 'human-review', verdict: 'rejected', note: 'n' }, { id: 'r1', source: 'codex', verdict: 'rejected', note: 'n' }] }
  assert.match(lessonsProblem({ ...reviewed, lessons: [] }), /1 corrections have no lesson: h1;/)
  assert.doesNotMatch(lessonsProblem({ ...run, lessons: [], friction: [] }) ?? '', /back:2/)
  assert.deepEqual(ledgerEntry('/nowhere', run).backs.map(b => `${b.from}>${b.to}`), ['second_review>build'])
})

test('every finding is an object with an id', () => {
  const { dir } = repo()
  withRun(dir)
  assert.match(cli(dir, 'put', 'findings', '[null]').stderr, /object with an id/)
  assert.match(cli(dir, 'put', 'tasks', '[{"title":"no id"}]').stderr, /object with an id/)
})

test('the ledger says how often each source\'s findings were fixed, duplicates aside', () => {
  const out = summary([{ run: 'a', findings: { 'codex:fixed': 3, 'codex:rejected': 1, 'angle-standards:rejected': 9, 'angle standards:fixed': 1, 'angle standards:duplicate': 4 } }])
  assert.match(out, /codex\s+3 \/ 4\s+75%/)
  assert.match(out, /angle standards\s+1 \/ 10\s+10%/)
})

test('the ledger keeps what the session carried at the conductor\'s first call', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sl-usage-'))
  const main = join(dir, 's.jsonl')
  const row = (id, ts, ctx) => JSON.stringify({ type: 'assistant', timestamp: ts, message: { id, model: 'm', usage: { input_tokens: 1, cache_read_input_tokens: ctx, cache_creation_input_tokens: 0, output_tokens: 1 } } })
  writeFileSync(main, [row('b', '2026-01-01T00:02:00Z', 200_000), row('a', '2026-01-01T00:01:00Z', 90_000)].join('\n') + '\n')
  const u = usage({ started_at: '2026-01-01T00:00:00Z', transcripts: [main] }, [])
  assert.equal(u.first_context, 90_001)
  assert.match(summary([{ run: 'r', usage: u }]), /first call: 90k tokens \(median\); above 60k/)
})

test('a stage\'s working time runs from its start to its pass, wait, block or the round back, and the board takes the median', () => {
  const at = m => `2026-01-01T00:${String(m).padStart(2, '0')}:00Z`
  const run = [{ kind: 'stage', stage: 'build', verb: 'start', ts: at(0) }, { kind: 'stage', stage: 'build', verb: 'pass', ts: at(10) },
    { kind: 'stage', stage: 'verify', verb: 'start', ts: at(10) }, { kind: 'stage', stage: 'verify', verb: 'back', ts: at(14) },
    { kind: 'stage', stage: 'build', verb: 'start', ts: at(14) }, { kind: 'stage', stage: 'build', verb: 'wait', ts: at(16) }]
  assert.deepEqual(stageDurations(run), { build: 12 * 60_000, verify: 4 * 60_000 })
  assert.deepEqual(typicalDurations([run, [{ kind: 'stage', stage: 'build', verb: 'start', ts: at(0) }, { kind: 'stage', stage: 'build', verb: 'pass', ts: at(2) }], run]).build, 12 * 60_000)
})

test('a check\'s clip is a real GIF inside the evidence folder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sl-clip-'))
  writeFileSync(join(dir, 'step1-a.gif'), Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(64)]))
  writeFileSync(join(dir, 'step1-b.gif'), PNG)
  assert.equal(clipProblem(dir, 'step1-a.gif'), null)
  assert.match(clipProblem(dir, 'step1-b.gif'), /is not a GIF/)
  assert.match(clipProblem(dir, 'step1-a.png'), /not a \.gif/)
  assert.match(clipProblem(dir, '../x.gif'), /does not exist|not a file in the evidence folder/)
})

test('hard decisions go on the run\'s ledger line, and ledger --decisions lists them newest first for the next contract', () => {
  const { dir } = repo()
  withRun(dir, { lane: { ...LANE, hard: ['users.plan is a string enum', 'the export is async'] }, started_at: '2026-01-02T00:00:00Z' })
  writeFileSync(join(dir, '.start-story', 'sc-1', 'signoff.json'), JSON.stringify({ decisions: [{ title: 'the export is async', chose: 'a background job', over: 'a synchronous download', why: 'large accounts time out', advisor: 'x' }] }))
  assert.deepEqual(ledgerEntry(dir, load(dir)).decisions, { hard: ['users.plan is a string enum', 'the export is async'],
    signed: [{ title: 'the export is async', chose: 'a background job', over: 'a synchronous download', why: 'large accounts time out' }] })
  assert.equal(ledgerEntry(dir, { ...load(dir), lane: { ...LANE, hard: [] }, story: 'sc-none' }).decisions, null)
  assert.equal(cli(dir, 'end').status, 0)
  mkdirSync(dirname(ledgerFile(dir)), { recursive: true })
  appendFileSync(ledgerFile(dir), JSON.stringify({ run: 'newer', story: 'sc-2', pr: 9, started_at: '2026-02-01T00:00:00Z', decisions: { hard: ['a public API field'], signed: [] } }) + '\n')
  const out = cli(dir, 'ledger', '--decisions').stdout
  assert.match(out, /sc-2 \(PR #9\), 2026-02-01:\n    - hard: a public API field\n  sc-1 \(PR #7\), 2026-01-02:\n    - the export is async: chose a background job over a synchronous download, because large accounts time out\n    - hard: users\.plan is a string enum/)
  assert.doesNotMatch(out, /Sent back|Lessons/)
})

test('the ledger compares factory versions: runs, rounds back, tokens, share checking and failed tool calls, each with its run count', () => {
  const used = (build, review) => ({ by_stage: { build: { input: build }, second_review: { input: review } } })
  const entries = [
    { run: 'a', factory: '0.24.0', started_at: '2026-01-01', backs: [{}, {}], usage: used(600_000, 400_000) },
    { run: 'b', factory: '0.24.0', started_at: '2026-01-02', backs: [], usage: used(300_000, 100_000) },
    { run: 'c', factory: '0.25.0', started_at: '2026-02-01', backs: [{}], friction: { tool_failed: 3 } },
  ]
  const out = summary(entries)
  assert.match(out, /By factory version \(each with its run count: one or two runs are not a trend\):\n  0\.24\.0\s+2 runs · 1\.0 rounds back\/run · 1,000k tokens\/run \(median of 2\) · 36% checking · – failed tool calls\/run\n  0\.25\.0\s+1 run  · 1\.0 rounds back\/run · tokens – · checking – · 3\.0 failed tool calls\/run/)
})

test('the story is read at the contract and again before each push; a changed story stops the push until the human says the plan holds', () => {
  const storyCli = (cwd, args, env) => spawnSync('node', [LOOP, 'story', ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...env } })
  const { dir } = repo()
  const bin = mkdtempSync(join(tmpdir(), 'sl-short-'))
  const text = join(bin, 'story.json')
  const fake = join(bin, 'short')
  writeFileSync(fake, `#!/bin/sh\n[ "$1" = story ] && [ "$2" = 1 ] && [ "$5" = '%j' ] || exit 9\ncat "${text}"\n`, { mode: 0o755 })
  const env = { STORY_LOOP_SHORT: fake }
  withRun(dir, { story_text: undefined })
  assert.match(passProblem(dir, load(dir), 'contract'), /read the story the plan is signed on first/)
  writeFileSync(text, `Loading…{"name":"Weekly email","description":"Parents get one."}`)
  assert.match(storyCli(dir, [], env).stdout, /"Weekly email" is the text the plan is signed on/)
  const signed = load(dir).story_text.digest
  const atPush = () => { const r = load(dir); for (const id of GRAPH.stages.map(x => x.id).slice(0, GRAPH.stages.findIndex(x => x.id === 'push'))) r.stages[id].status = 'passed'; r.stages.push = { ...r.stages.push, status: 'running', attempt: 1 }; save(dir, r) }
  atPush()
  assert.match(storyProblem(load(dir)), /read the story again before publishing/)
  assert.equal(storyCli(dir, [], env).status, 0)
  assert.equal(storyProblem(load(dir)), null)
  writeFileSync(text, '{"name":"Weekly email","description":"Parents and teachers get one."}')
  const changed = storyCli(dir, [], env)
  assert.equal(changed.status, 1)
  assert.match(changed.stdout, /CHANGED since the sign-off[\s\S]*critical: the story changed since sign-off/)
  assert.match(storyProblem(load(dir)), /has not said the plan still holds/)
  assert.match(storyCli(dir, ['--accept', 'fine'], env).stderr, /human: <their words>/)
  assert.equal(storyCli(dir, ['--accept', 'human: teachers are fine, same page'], env).status, 0)
  assert.notEqual(load(dir).story_text.digest, signed)
  assert.equal(storyProblem(load(dir)), null)
  // A story that cannot be read is recorded as such once, never silently passed as unchanged.
  const other = repo().dir
  withRun(other, { story_text: undefined })
  assert.match(storyCli(other, [], { STORY_LOOP_SHORT: join(bin, 'missing') }).stderr, /could not be read.*story --unavailable/)
  assert.equal(storyCli(other, ['--unavailable', 'no Shortcut token on this machine'], env).status, 0)
  assert.doesNotMatch(passProblem(other, load(other), 'contract') ?? '', /read the story/)
})

test('task <id> patches one task: only its mutable fields, the rest of the list and its earlier rounds untouched', () => {
  const { dir } = repo()
  withRun(dir)
  const list = Array.from({ length: 8 }, (_, i) => ({ id: `t${i + 1}`, title: `task ${i + 1}`, tier: 'sonnet', status: 'pending' }))
  assert.equal(cli(dir, 'put', 'tasks', JSON.stringify(list)).status, 0)
  update(dir, r => { r.tasks[1] = { ...r.tasks[1], attempt: 1, friction: 'flaky spec', returns: 1 }; return r })
  const out = cli(dir, 'task', 't2', '{"status":"accepted","files":["a.rb"],"steps":[1]}')
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /task t2: status, files, steps\. 1 of 8 accepted/)
  const t2 = load(dir).tasks[1]
  assert.deepEqual([t2.status, t2.files, t2.steps, t2.friction, t2.returns, t2.attempt, t2.title], ['accepted', ['a.rb'], [1], 'flaky spec', 1, 1, 'task 2'])
  assert.deepEqual(load(dir).tasks.map(t => t.id), list.map(t => t.id), 'every other task stays, in order')
  // Refusals: an unknown id, the id or the round, a field the list does not have, not an object.
  assert.match(cli(dir, 'task', 't9', '{"status":"accepted"}').stderr, /no task "t9".*t1, t2/)
  assert.match(cli(dir, 'task', 't1', '{"id":"t7"}').stderr, /id and attempt do not change/)
  assert.match(cli(dir, 'task', 't1', '{"attempt":3}').stderr, /id and attempt do not change/)
  assert.match(cli(dir, 'task', 't1', '{"colour":"red"}').stderr, /task fields are status, title, tier, files, steps, friction, returns/)
  assert.match(cli(dir, 'task', 't1', '[1]').stderr, /usage: loop\.mjs task <id>/)
  // A batch of patches: in order, and the first refusal stops it with what landed.
  const b = cli(dir, 'batch', JSON.stringify([['task', 't1', '{"status":"running"}'], ['task', 't3', '{"status":"accepted"}'], ['task', 't9', '{"status":"x"}'], ['task', 't4', '{"status":"running"}']]))
  assert.equal(b.status, 1)
  assert.match(b.stderr, /2 of 4 recorded[\s\S]*op 3 \(task t9\) refused[\s\S]*not run: op 4 \(task t4\)/)
  assert.deepEqual(load(dir).tasks.slice(0, 4).map(t => t.status), ['running', 'accepted', 'accepted', 'pending'])
})

test('per-task patches cost a fraction of restating the list: eight tasks updated twice', () => {
  const tasks = Array.from({ length: 8 }, (_, i) => ({ id: `t${i + 1}`, title: `Implement part ${i + 1} of the feature with its spec`, tier: 'sonnet', status: 'pending' }))
  let full = 0, patch = 0
  for (const [i, t] of tasks.entries()) for (const status of ['running', 'accepted']) {
    t.status = status
    if (status === 'accepted') Object.assign(t, { files: [`app/models/part_${i + 1}.rb`, `spec/models/part_${i + 1}_spec.rb`], steps: [1, 2] })
    full += `node loop.mjs put tasks '${JSON.stringify(tasks)}'`.length
    patch += `node loop.mjs task ${t.id} '${JSON.stringify(status === 'accepted' ? { status, files: t.files, steps: t.steps } : { status })}'`.length
  }
  assert.ok(patch * 4 < full, `patches ${patch} bytes, full lists ${full} bytes`)
  console.log(`# task updates, 8 tasks x 2: full lists ${full} bytes, patches ${patch} bytes (${Math.round(100 - patch / full * 100)}% less)`)
})

test('compound moves: start launches parallel siblings together and pass --start opens the next stage atomically', () => {
  const { dir, git, commit } = repo()
  withRun(dir, { environment: ENV })
  commit('a.js', 'export const x = 1\n')
  update(dir, r => {
    r.stages.contract.status = 'passed'
    r.stages.build.status = 'passed'
    r.stages.quality.status = 'running'
    const tree = git('rev-parse', 'HEAD^{tree}'), head = git('rev-parse', 'HEAD'), base = git('merge-base', 'main', 'HEAD')
    r.evidence = { quality: { tree, commit: head, merge_base: base, base: 'main', lint: [{ command: 'true', exit: 0, output: '' }], no_lint: null, flags: {}, dispositions: {} } }
    return r
  })
  // Non-sibling stages in one start are refused without starting anything.
  const bad = cli(dir, 'start', 'quality', 'push')
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /same parallel group/)
  // Passing quality with --start opens all three parallel siblings in one call.
  const ps = cli(dir, 'pass', 'quality', 'clean', '--start', 'second_review', 'test_review', 'verify')
  assert.equal(ps.status, 0, ps.stdout + ps.stderr)
  const run = load(dir)
  assert.equal(run.stages.quality.status, 'passed')
  assert.equal(run.stages.second_review.status, 'running')
  assert.equal(run.stages.test_review.status, 'running')
  assert.equal(run.stages.verify.status, 'running')
  assert.ok(run.stages.second_review.request?.id)
  assert.ok(run.stages.verify.request?.id)
  // A refused pass with --start starts nothing.
  const failPass = cli(dir, 'pass', 'second_review', 'done', '--start', 'push')
  assert.equal(failPass.status, 1)
  assert.equal(load(dir).stages.push.status, 'pending')
})

test('quality carries accepted file-scoped signal across commits when that file is byte-for-byte unchanged, and drops it when edited', () => {
  const { dir, commit } = repo()
  withRun(dir)
  update(dir, r => { r.stages.contract.status = 'passed'; r.stages.build.status = 'passed'; return r })
  commit('style.css', '/* stylelint-disable selector-class-pattern */\n.a {}\n')
  assert.equal(cli(dir, 'start', 'quality').status, 0)
  assert.equal(quality(dir, '--lint', 'true').status, 1)
  assert.equal(cli(dir, 'quality', 'accept', 'style.css:1:lint-disable', 'BEM convention').status, 0)
  // Unrelated file changes: style.css blob SHA is identical -> disposition carries over.
  commit('other.rb', 'x = 1\n')
  const q2 = quality(dir, '--lint', 'true', '--lint', 'true')
  assert.equal(q2.status, 0, q2.stdout + q2.stderr)
  assert.equal(load(dir).evidence.quality.dispositions['style.css:1:lint-disable'], 'BEM convention')
  // Now style.css itself changes: blob SHA differs -> disposition must NOT carry.
  commit('style.css', '/* stylelint-disable selector-class-pattern */\n.a { color: red; }\n')
  const q3 = quality(dir, '--lint', 'true')
  assert.equal(q3.status, 1)
  assert.equal(load(dir).evidence.quality.dispositions['style.css:1:lint-disable'], undefined)
})

test('walkthrough --check validates without modifying state and angleBrief stays lean on deltas', async () => {
  const { angleBrief } = await import('../skills/story-loop/scripts/loop.mjs')
  const run = {
    lane: { hard: [] },
    findings: [
      { id: 'r1', verdict: 'rejected', title: 'rejected finding', note: 'intentional', file: 'a.rb' },
      { id: 'r2', verdict: 'duplicate', title: 'dup of r1', duplicate_of: 'r1', file: 'a.rb' },
      { id: 'r3', verdict: 'fixed', title: 'fixed on touched file', file: 'b.rb' },
      { id: 'r4', verdict: 'fixed', title: 'fixed on untouched file', file: 'c.rb' },
    ],
  }
  const brief = angleBrief(run, null, 'req-1', { files: ['b.rb'], scope: 'delta' })
  assert.match(brief, /r1 rejected/)
  assert.doesNotMatch(brief, /r2 duplicate/, 'duplicates are omitted')
  assert.match(brief, /r3 fixed/, 'fixed finding on delta file is kept')
  assert.doesNotMatch(brief, /r4 fixed/, 'fixed finding on untouched file is collapsed')
  assert.match(brief, /1 earlier fixed finding on files outside this delta omitted/)
})
