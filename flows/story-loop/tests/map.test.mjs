// The map and the sign-off page: what loop.mjs accepts for each, and what it records.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mapProblem, mapDrift, signoffProblem, lastSetup, PATTERNS, AREAS, catalog, catalogProblem, patternIndex, areasOf, detectStack, load, save, runDir, changedRanges } from '../skills/story-loop/scripts/loop.mjs'
import { summary } from '../skills/story-loop/scripts/ledger.mjs'
import { repo, withRun, LANE, boardFetch, freePort } from './helpers.mjs'
globalThis.fetch = boardFetch()

const LOOP = fileURLToPath(new URL('../skills/story-loop/scripts/loop.mjs', import.meta.url))
const SERVER = fileURLToPath(new URL('../skills/story-loop/board/server.mjs', import.meta.url))
const cli = (cwd, ...args) => spawnSync('node', [LOOP, ...args], { cwd, encoding: 'utf8' })

// Form → controller → new service → table; the mailer is there and untouched.
const map = () => ({
  lead: 'A toggle in the settings form saves one column; a service builds the digest.',
  layers: ['Client', 'Entry points', 'Domain', 'Data'],
  nodes: [
    { id: 'form', name: 'SettingsForm', kind: 'Component', layer: 0, state: 'changed', files: ['form.js'], what: 'Adds the toggle.', why: 'The other toggles live here.' },
    { id: 'ctrl', name: 'SettingsController', kind: 'Controller', layer: 1, state: 'changed', files: ['ctrl.rb'], what: 'Permits the param.', why: 'Existing endpoint.' },
    { id: 'digest', name: 'WeeklyDigest', kind: 'Service object', layer: 2, state: 'new', files: ['digest.rb'], what: 'Builds one digest.', why: 'Keeps the query out of the job.',
      pattern: { id: 'service-object', why: 'Mailer and preview need it.', cost: 'One more place to look.' }, precedent: { file: 'a.txt', text: 'Same shape.' } },
    { id: 'mailer', name: 'Mailer', kind: 'Mailer', layer: 3, state: 'existing', what: 'Sends it.', why: 'Reused as is.' },
  ],
  edges: [
    { id: 'save', from: 'form', to: 'ctrl', label: 'PATCH /settings', state: 'changed', at: 'form.js:1' },
    { id: 'send', from: 'digest', to: 'mailer', label: 'deliver_later', state: 'new', at: 'digest.rb:1' },
  ],
  flows: [{ step: 1, title: 'A parent turns it on', path: [{ edge: 'save', text: 'The form sends the settings.' }] }],
})
const ranges = { 'form.js': [[1, 1]], 'ctrl.rb': [[1, 2]], 'digest.rb': [[1, 9]], 'spec.rb': [[1, 3]] }
const built = { ranges, tests: ['spec.rb'], exists: f => f === 'a.txt' }
const signoff = () => ({
  goals: [{ step: 1, text: 'A parent can turn the weekly email on.', proof: 'browser check' }], actor: 'A signed-in parent',
  lane: { lane: 'standard', why: 'One column, cheap to change.', flag: false }, branch: 'feat/sc-1-thing', base: 'main', map: map(),
  decisions: [{ title: 'Opt-in', chose: 'Default false.', over: 'Opt-out.', why: 'Nobody gets mail unasked.' }],
  out: ['No unsubscribe link.'], setup: [{ label: 'Browser', value: 'Chrome', same: true }],
})

test('a planned map needs components, where they sit and why, and patterns only from the catalog', () => {
  assert.equal(mapProblem(map()), null)
  const big = map(); big.nodes = Array.from({ length: 13 }, (_, i) => ({ ...big.nodes[3], id: `n${i}` }))
  assert.match(mapProblem(big), /not an overview/)
  const noWhy = map(); delete noWhy.nodes[0].why
  assert.match(mapProblem(noWhy), /node form needs "why"/)
  const invented = map(); invented.nodes[2].pattern.id = 'hexagonal-onion'
  assert.match(mapProblem(invented), /not in the catalog/)
  const free = map(); delete free.nodes[2].pattern.cost
  assert.match(mapProblem(free), /what it costs here/)
  const ghost = map(); ghost.edges[0].to = 'nowhere'
  assert.match(mapProblem(ghost), /two different node ids/)
  const lost = map(); lost.flows[0].path[0].edge = 'nope'
  assert.match(mapProblem(lost), /"nope" is not an edge id/)
  assert.match(mapProblem(map(), { exists: () => false }), /precedent a.txt is not a file/)
  assert.equal(catalogProblem(PATTERNS), null, 'every entry of the built-in catalog is complete')
})

test('a map as built holds every changed file once and names the line of every new call', () => {
  assert.equal(mapProblem(map(), built), null)
  const missing = map(); missing.nodes[1].files = []
  assert.match(mapProblem(missing, built), /marked changed, but none of its files changed/)
  const hidden = map(); hidden.nodes[1].state = 'existing'
  assert.match(mapProblem(hidden, built), /marked existing, but ctrl.rb changed/)
  const twice = map(); twice.nodes[1].files.push('form.js')
  assert.match(mapProblem(twice, built), /form.js is in two components/)
  assert.match(mapProblem(map(), { ...built, tests: [] }), /not on the map: spec.rb/)
  const nowhere = map(); delete nowhere.edges[1].at
  assert.match(mapProblem(nowhere, built), /edge send is new: name the line/)
  const far = map(); far.edges[1].at = 'digest.rb:40'
  assert.match(mapProblem(far, built), /line 40 is not near any changed line/)
})

test('what differs from the signed plan needs its reason', () => {
  const plan = map(); plan.nodes = plan.nodes.filter(n => n.id !== 'digest'); plan.edges = [plan.edges[0]]
  plan.nodes.push({ id: 'job', name: 'DigestJob', kind: 'Job', layer: 2, state: 'new', what: 'Sends.', why: 'Async.' })
  assert.deepEqual(mapDrift(plan, map()).map(d => d.what), ['digest', 'job', 'digest>mailer'])
  assert.match(mapProblem(map(), { ...built, planned: plan }), /not as signed: WeeklyDigest is new, but the plan did not have it/)
  const said = { ...map(), drift: [{ what: 'digest', why: 'The job grew a second caller.' }, { what: 'job', why: 'Folded into the mailer call.' }, { what: 'digest>mailer', why: 'Follows from the service.' }] }
  assert.equal(mapProblem(said, { ...built, planned: plan }), null)
  assert.deepEqual(mapDrift(map(), map()), [])
})

test('a sign-off is short, names what it was chosen over, and needs the map outside the light lane', () => {
  assert.equal(signoffProblem(signoff()), null)
  const heavy = { ...signoff(), lane: { lane: 'heavy', why: 'A new column.', flag: 'weekly_mail' }, risk: { blast_radius: 'medium', behavior: 'low', undo: 'high', evidence: 'low', sensitivity: 'low', novelty: 'low', dependencies: 'low' } }
  heavy.decisions = [{ ...heavy.decisions[0], then: 'New accounts get no mail.', over_then: 'Every account gets mail until it opts out.' }]
  assert.equal(signoffProblem(heavy), null, 'a whole heavy sign-off: the risk reading and what follows from each option')
  assert.match(signoffProblem({ ...heavy, risk: undefined }), /the heavy lane reads the risk/)
  const long = signoff(); long.goals[0].text = 'x'.repeat(161)
  assert.match(signoffProblem(long), /one line/)
  const bare = signoff(); delete bare.decisions[0].over
  assert.match(signoffProblem(bare), /what it was chosen over/)
  const noMap = signoff(); delete noMap.map
  assert.match(signoffProblem(noMap), /standard lane needs the map/)
  noMap.lane.lane = 'light'
  assert.equal(signoffProblem(noMap), null)
  const link = signoff(); link.screens = [{ title: 'Toggle', url: 'javascript:alert(1)' }]
  assert.match(signoffProblem(link), /web link/)
  // the story's words against the code's names: optional, one line each
  const words = signoff(); words.terms = [{ word: 'shelf', code: 'ReadingList (app/models/reading_list.rb)', not: 'the Shelf design-system component' }]
  assert.equal(signoffProblem(words), null)
  words.terms.push({ word: 'flow' })
  assert.match(signoffProblem(words), /term 2 needs "word".*and "code"/)
  words.terms = [{ word: 'shelf', code: 'ReadingList', not: 'x'.repeat(161) }]
  assert.match(signoffProblem(words), /term 1 \(shelf\): "not"/)
  words.terms = Array.from({ length: 9 }, () => ({ word: 'w', code: 'c' }))
  assert.match(signoffProblem(words), /terms: at most 8/)
})

test('loop.mjs signoff records a version, keeps the one before, and stops once the contract is signed', () => {
  const { dir } = repo()
  withRun(dir, { signoff: undefined })
  const file = join(dir, '.start-story', 's.json')
  writeFileSync(file, JSON.stringify(signoff()))
  const out = cli(dir, 'signoff', file)
  assert.equal(out.status, 0, out.stderr)
  assert.equal(load(dir).signoff.revision, 1)
  // A standard story names where it ends, and who acts in it.
  writeFileSync(file, JSON.stringify({ ...signoff(), out: [] }))
  assert.match(cli(dir, 'signoff', file).stderr, /out: the standard lane names at least one thing this story does not do/)
  writeFileSync(file, JSON.stringify({ ...signoff(), actor: undefined }))
  assert.match(cli(dir, 'signoff', file).stderr, /actor: who does this/)
  writeFileSync(file, JSON.stringify({ ...signoff(), out: ['No digest email.'] }))
  assert.equal(cli(dir, 'signoff', file).status, 0)
  const kept = f => JSON.parse(readFileSync(join(runDir(dir, load(dir)), f), 'utf8'))
  assert.equal(kept('signoff.json').revision, 2)
  assert.deepEqual(kept('signoff.prev.json').out, ['No unsubscribe link.'])
  writeFileSync(file, JSON.stringify({ ...signoff(), goals: [] }))
  assert.match(cli(dir, 'signoff', file).stderr, /goals: one line per Test Step/)
  const run = load(dir); run.stages.contract.status = 'passed'; save(dir, run)
  writeFileSync(file, JSON.stringify(signoff()))
  assert.match(cli(dir, 'signoff', file).stderr, /does not change afterwards/)
})

test('the walkthrough of a standard story needs the map, checked against the diff and the signed plan', () => {
  const r = repo()
  r.commit('form.js', 'toggle\n'); r.commit('ctrl.rb', 'permit\n'); r.commit('digest.rb', 'build\n'); r.commit('spec.rb', 'it works\n')
  withRun(r.dir)
  assert.deepEqual(Object.keys(changedRanges(r.dir, 'main')).sort(), ['ctrl.rb', 'digest.rb', 'form.js', 'spec.rb'])
  const w = { summary: [{ label: 'Goal', text: 'A toggle.' }], tests: [{ file: 'spec.rb', proves: 'It works.' }],
    chapters: [{ step: 1, title: 'The toggle', changes: ['form.js', 'ctrl.rb', 'digest.rb'].map(file => ({ file, what: 'One line.', fold: 'One line.' })) }] }
  const wf = join(r.dir, '.start-story', 'w.json'), mf = join(r.dir, '.start-story', 'm.json'), sf = join(r.dir, '.start-story', 's.json')
  writeFileSync(wf, JSON.stringify(w)); writeFileSync(mf, JSON.stringify(map()))
  assert.match(cli(r.dir, 'walkthrough', wf).stderr, /standard lane needs the map/)
  // The plan signed had no service: building one is drift, and stands only with a reason.
  const plan = signoff(); plan.map.nodes = plan.map.nodes.filter(n => n.id !== 'digest'); plan.map.edges = [plan.map.edges[0]]
  writeFileSync(sf, JSON.stringify(plan))
  assert.equal(cli(r.dir, 'signoff', sf).status, 0)
  assert.match(cli(r.dir, 'walkthrough', wf, '--map', mf).stderr, /map: not as signed: WeeklyDigest is new/)
  writeFileSync(mf, JSON.stringify({ ...map(), drift: [{ what: 'digest', why: 'Two callers.' }, { what: 'digest>mailer', why: 'Follows.' }] }))
  const ok = cli(r.dir, 'walkthrough', wf, '--map', mf)
  assert.equal(ok.status, 0, ok.stderr)
  assert.equal(JSON.parse(readFileSync(join(runDir(r.dir, load(r.dir)), 'walkthrough.json'), 'utf8')).map.nodes.length, 4)
  const light = load(r.dir); light.lane = { ...LANE, lane: 'light' }; save(r.dir, light)
  assert.equal(cli(r.dir, 'walkthrough', wf).status, 0, 'a light change may go without the map')
})

test('the index is one line per pattern, and the last run here answers the setup questions', () => {
  const { dir } = repo()
  const out = cli(dir, 'patterns')
  assert.match(out.stdout, /^  service-object: fits when /m)
  assert.match(out.stdout, /^  eager-loading: applies when /m)
  withRun(dir)
  assert.equal(lastSetup(dir), null)
  mkdirSync(join(dir, '.start-story', 'sc-0'), { recursive: true })
  writeFileSync(join(dir, '.start-story', 'sc-0', 'run-1700000000000.json'), JSON.stringify({ story: 'sc-0', browser: 'chrome', evidence_sharing: 'pr', environment: { url: 'http://127.0.0.1:3000', kind: 'local', server: 'bin/dev' } }))
  assert.deepEqual(lastSetup(dir), { story: 'sc-0', browser: 'chrome', reviewer: null, evidence_sharing: 'pr', environment: { url: 'http://127.0.0.1:3000', kind: 'local' } })
  assert.match(cli(dir, 'last-setup').stdout, /"browser":"chrome"/)
  assert.ok(existsSync(join(dir, '.start-story')))
})

test('the board serves the sign-off with the version before it and the catalog entries its map names', async t => {
  const { dir } = repo()
  withRun(dir, { signoff: undefined })
  const port = await freePort()
  const server = spawn('node', [SERVER, '--root', dir, '--port', String(port), '--no-open'], { stdio: 'ignore' })
  t.after(() => server.kill())
  await new Promise(ok => setTimeout(ok, 600))
  const get = () => fetch(`http://127.0.0.1:${port}/api/signoff`)
  assert.equal((await get()).status, 404, 'no page before one is recorded')
  const file = join(dir, '.start-story', 's.json')
  writeFileSync(file, JSON.stringify(signoff()))
  assert.equal(cli(dir, 'signoff', file).status, 0)
  const first = await (await get()).json()
  assert.equal(first.signoff.revision, 1)
  assert.equal(first.prev, null)
  assert.equal(first.patterns['service-object'].name, 'Service object', 'the teaching text comes from the catalog, not from the agent')
  assert.equal(first.repo, 'acme/app')
  writeFileSync(file, JSON.stringify({ ...signoff(), out: ['No unsubscribe link.', 'No per-child choice.'] }))
  assert.equal(cli(dir, 'signoff', file).status, 0)
  const second = await (await get()).json()
  assert.deepEqual([second.signoff.revision, second.prev.revision, second.prev.out.length], [2, 1, 1])
})

test('the catalog tells a pattern (a choice with a cost) from a practice (a rule), and both from a gap', () => {
  const m = map(); m.nodes[2].practices = [{ id: 'eager-loading', state: 'follows', how: 'One query for the digest.' }, { id: 'bounded-lists', state: 'breaks', how: 'No limit on the lessons.' }]
  m.gaps = [{ node: 'digest', name: 'Digest builder', why: 'No entry names a per-recipient builder.' }]
  assert.equal(mapProblem(m), null)
  const asPattern = map(); asPattern.nodes[2].pattern.id = 'eager-loading'
  assert.match(mapProblem(asPattern), /the pattern "eager-loading" is not in the catalog/, 'a practice is not a pattern')
  const asPractice = map(); asPractice.nodes[2].practices = [{ id: 'service-object', state: 'follows', how: 'x' }]
  assert.match(mapProblem(asPractice), /the practice "service-object" is not in the catalog/)
  const vague = map(); vague.nodes[2].practices = [{ id: 'eager-loading', state: 'mostly', how: 'x' }]
  assert.match(mapProblem(vague), /state is follows or breaks/)
  const nowhere = map(); nowhere.gaps = [{ node: 'ghost', name: 'x', why: 'y' }]
  assert.match(mapProblem(nowhere), /gaps: at most 6, each names a node/)
  assert.match(catalogProblem([{ id: 'x', kind: 'pattern', area: 'data', name: 'X', is: 'A thing.', fits: 'it fits' }]), /a pattern says when it is wrong/)
  assert.match(catalogProblem([{ id: 'x', kind: 'practice', area: 'data', name: 'X', is: 'A rule.', fits: 'it applies' }]), /what goes wrong when it is broken/)
  assert.match(catalogProblem([{ id: 'x', kind: 'practice', area: 'everything', name: 'X', is: 'A rule.', fits: 'y', breaks: 'z' }]), /area is one of/)
})

test('the index is cut down to the repository\'s stack and the areas the story touches', () => {
  const all = patternIndex(PATTERNS).split('\n').length
  const rails = patternIndex(PATTERNS, { stack: ['rails'], areas: areasOf(['app/models/user.rb', 'db/migrate/1_x.rb']) })
  assert.ok(rails.split('\n').length < all * 0.6, 'a data story reads well under the whole catalog')
  assert.match(rails, /safe-migration/)
  assert.doesNotMatch(rails, /custom-hook|turbo-frame|focus-management/)
  assert.match(patternIndex(PATTERNS, { stack: ['react'], areas: areasOf(['app/javascript/x.jsx']) }), /custom-hook[\s\S]*focus-management/)
  assert.doesNotMatch(patternIndex(PATTERNS, { stack: [], areas: AREAS }), /concern-mixin|turbo-frame|stable-keys/, 'entries of a stack the repository does not have are left out')
  const { dir } = repo()
  writeFileSync(join(dir, 'Gemfile'), "gem 'rails'\ngem 'turbo-rails'\n"); writeFileSync(join(dir, 'package.json'), '{"dependencies":{"react":"19"}}')
  assert.deepEqual(detectStack(dir), ['rails', 'react', 'hotwire'])
  assert.match(cli(dir, 'patterns', '--areas', 'a11y').stdout, /Practices .* · 12\n/)
  assert.match(cli(dir, 'patterns', '--areas', 'nonsense').stderr, /--areas takes/)
})

test('a repository adds its own entries, and a gap seen in two runs is named by the ledger', () => {
  const { dir } = repo()
  mkdirSync(join(dir, '.devloops'))
  const house = { id: 'tutor-serializer', kind: 'pattern', area: 'api', name: 'Tutor serializer', is: 'Our base serializer.', fits: 'an endpoint returns tutors', not: 'it returns anything else', cost: 'one more base class' }
  writeFileSync(join(dir, '.devloops', 'patterns.json'), JSON.stringify([house, { ...PATTERNS.find(p => p.id === 'service-object'), name: 'Interactor' }]))
  const list = catalog(dir)
  assert.equal(list.length, PATTERNS.length + 1, 'a house entry with a built-in id replaces it')
  assert.equal(list.find(p => p.id === 'service-object').name, 'Interactor')
  assert.match(cli(dir, 'patterns').stdout, /tutor-serializer \(house\): fits when an endpoint returns tutors/)
  const m = map(); m.nodes[1].pattern = { id: 'tutor-serializer', why: 'It returns tutors.', cost: 'A base class.' }
  assert.match(mapProblem(m), /not in the catalog/)
  assert.equal(mapProblem(m, { catalog: list }), null)
  writeFileSync(join(dir, '.devloops', 'patterns.json'), JSON.stringify([{ ...house, kind: 'idea' }]))
  assert.match(cli(dir, 'patterns').stderr, /\.devloops\/patterns\.json: entry tutor-serializer: kind is pattern/)
  const run = n => ({ run: `r${n}`, story: `sc-${n}`, lessons: [], catalog_gaps: n < 3 ? ['Digest builder'] : ['digest builder', 'Other'] })
  assert.match(summary([run(1), run(3)]), /Missing from the pattern catalog[^\n]*\n +2×  digest builder\n +1×  other/)
  assert.doesNotMatch(summary([{ run: 'r', story: 's', lessons: [] }]), /Missing from the pattern catalog/)
})
