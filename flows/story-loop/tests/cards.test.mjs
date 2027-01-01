// Decisions as cards, the risk reading, and a run started from the human's own words.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { repo } from './helpers.mjs'
import { storyId, taskId, fetchStory, signoffProblem, cardProblem, load, RISK } from '../skills/story-loop/scripts/loop.mjs'
import { ledgerEntry, decisions } from '../skills/story-loop/scripts/ledger.mjs'
import { reportDraft } from '../skills/story-loop/scripts/report-draft.mjs'
import { bareComments } from '../skills/story-loop/scripts/quality.mjs'

const LOOP = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'story-loop', 'scripts', 'loop.mjs')
const cli = (cwd, ...args) => spawnSync('node', [LOOP, ...args], { cwd, encoding: 'utf8' })
const risk = (over = {}) => ({ ...Object.fromEntries(RISK.map(k => [k, 'low'])), ...over })
const signoff = (over = {}) => ({
  goals: [{ step: 1, text: 'A parent can turn the weekly email on.', proof: 'browser check' }], actor: 'A signed-in parent',
  lane: { lane: 'light', why: 'Copy only.', flag: false }, branch: 'feat/sc-1-thing', base: 'main',
  decisions: [{ title: 'Opt-in', chose: 'Default false.', over: 'Opt-out.', why: 'Nobody gets mail unasked.' }], ...over,
})

test('words are a task: the same words give the same id, an id or a link is never one', () => {
  const id = taskId('Add a dark mode toggle to settings')
  assert.match(id, /^task-add-a-dark-mode-toggle-to-settin-[0-9a-f]{6}$/)
  assert.equal(taskId('Add a dark mode toggle to settings'), id)
  assert.notEqual(taskId('Add a dark mode toggle to settings!'), id, 'other words are another task')
  assert.equal(storyId(id), id, 'continue and worktree take the id')
  for (const not of ['SC-12', 'gh-3', 'darkmode', 'https://example.com/a b', '   ']) assert.equal(taskId(not), null, not)
  assert.equal(storyId('add a dark mode toggle'), null)
  assert.match(taskId('修复 登录'), /^task-[0-9a-f]{6}$/, 'words without ASCII keep only the hash')
  assert.equal(storyId(taskId('修复 登录')), taskId('修复 登录'))
})

test('words that mention a ticket are still a task; a second task beside a run is told to start from its words', () => {
  const { dir } = repo()
  const words = 'Remove references to https://app.shortcut.com/acme/story/123'
  assert.equal(cli(dir, 'init', words).status, 0)
  assert.equal(load(dir).story, taskId(words))
  cli(dir, 'start', 'contract')
  const second = cli(dir, 'init', 'Rename the settings page')
  assert.match(second.stderr, /loop\.mjs worktree "Rename the settings page"/)
  assert.equal(cli(dir, 'end').status, 0)
  assert.match(cli(dir, 'continue', 'task-gone-000000').stderr, /loop\.mjs init "<the task in your own words>"/)
})

test('init with words starts a task run whose story is those words; its id alone starts nothing', () => {
  const { dir } = repo()
  const started = cli(dir, 'init', 'Add a dark mode toggle', 'to settings')
  assert.equal(started.status, 0, started.stderr)
  const run = load(dir)
  assert.equal(run.story, taskId('Add a dark mode toggle to settings'))
  assert.deepEqual(fetchStory(run), { title: 'Add a dark mode toggle to settings', body: '' })
  assert.equal(cli(dir, 'start', 'contract').status, 0)
  assert.match(cli(dir, 'story').stdout, /story read: "Add a dark mode toggle to settings"/)
  assert.match(cli(dir, 'story').stdout, /unchanged since the sign-off/)
  const bare = cli(repo().dir, 'init', run.story)
  assert.equal(bare.status, 1)
  assert.match(bare.stderr, /a task starts from its words/)
})

test('a decision says what follows from each option; the heavy lane requires it and the risk reading', () => {
  assert.equal(signoffProblem(signoff()), null, 'outside heavy both are optional')
  assert.match(signoffProblem(signoff({ decisions: [{ ...signoff().decisions[0], then: 'x'.repeat(201) }] })), /what follows from each option/)
  const heavy = over => signoff({ lane: { lane: 'heavy', why: 'A new column.', flag: 'weekly_mail' }, out: ['No unsubscribe link.'], map: undefined, ...over })
  const problems = signoffProblem(heavy())
  assert.match(problems, /what follows from each option/)
  assert.match(problems, /the heavy lane reads the risk/)
  const full = signoffProblem(heavy({ risk: risk({ undo: 'high' }), decisions: [{ ...signoff().decisions[0], then: 'New accounts get no mail.', over_then: 'Every account gets mail until it opts out.' }] }))
  assert.doesNotMatch(full, /follows from|risk/)
})

test('the risk has seven readings and no overall level; a light lane does not carry a high undo', () => {
  assert.equal(signoffProblem(signoff({ risk: risk({ novelty: 'high' }) })), null, 'novelty alone does not outgrow light')
  assert.match(signoffProblem(signoff({ risk: risk({ blast_radius: 'high' }) })), /blast_radius reads high/)
  assert.match(signoffProblem(signoff({ risk: risk({ undo: 'high', sensitivity: 'high' }) })), /undo, sensitivity read high, which the light lane does not plan for/)
  assert.match(signoffProblem(signoff({ risk: { ...risk(), overall: 'low' } })), /exactly these readings/)
  assert.match(signoffProblem(signoff({ risk: risk({ undo: 'severe' }) })), /exactly these readings/)
  const { undo, ...six } = risk()
  assert.match(signoffProblem(signoff({ risk: six })), /exactly these readings/)
})

test('a question card orients, offers two to four options with what happens after each, and names one default', () => {
  const card = { stands: 'The migration is written; the column name is open.', options: [{ label: 'Keep', then: 'The build goes on with weekly_mail.', default: true }, { label: 'Rename', then: 'The migration is rewritten first.' }] }
  assert.equal(cardProblem(card), null)
  assert.match(cardProblem({ ...card, stands: '' }), /where the work stands/)
  assert.match(cardProblem({ ...card, options: [card.options[0]] }), /two to four options/)
  assert.match(cardProblem({ ...card, options: [card.options[0], { label: 'Rename' }] }), /what happens after it/)
  assert.match(cardProblem({ ...card, options: [card.options[0], { ...card.options[1], label: 'keep ' }] }), /same label/)
  assert.match(cardProblem({ ...card, options: card.options.map(o => ({ ...o, default: true })) }), /exactly one option is the default/)
  assert.match(cardProblem({ ...card, options: card.options.map(({ default: _, ...o }) => o) }), /exactly one option is the default/)
})

test('wait … human --card keeps the card with the question; starting the stage again drops it', () => {
  const { dir } = repo()
  cli(dir, 'init', 'sc-1')
  cli(dir, 'start', 'contract')
  const file = join(dir, 'card.json')
  writeFileSync(file, JSON.stringify({ stands: 'Two bases would work.', extra: 'dropped', options: [{ label: 'main', then: 'The PR targets main.', default: true }, { label: 'release', then: 'The PR targets release.' }] }))
  assert.match(cli(dir, 'wait', 'contract', 'copilot', 'x', '--card', file).stderr, /only a question to the human has a card/)
  writeFileSync(join(dir, 'bad.json'), JSON.stringify({ stands: 'x', options: [] }))
  assert.match(cli(dir, 'wait', 'contract', 'human', 'which base?', '--card', join(dir, 'bad.json')).stderr, /two to four options/)
  const asked = cli(dir, 'wait', 'contract', 'human', 'which base?', '--card', file)
  assert.equal(asked.status, 0, asked.stderr)
  const st = load(dir).stages.contract
  assert.equal(st.reason, 'which base?')
  assert.deepEqual(st.card, { stands: 'Two bases would work.', options: [{ label: 'main', then: 'The PR targets main.', default: true }, { label: 'release', then: 'The PR targets release.' }] })
  cli(dir, 'start', 'contract')
  assert.equal(load(dir).stages.contract.card, undefined)
  // With a sign-off page on record a yes at the contract approves it, so no card may share that wait.
  const page = join(dir, 'signoff.json')
  writeFileSync(page, JSON.stringify(signoff()))
  assert.equal(cli(dir, 'signoff', page).status, 0)
  const refused = cli(dir, 'wait', 'contract', 'human', 'which base?', '--card', file)
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /an answer there approves it/)
  assert.notEqual(load(dir).stages.contract.status, 'waiting')
})

test('a decision the human changed at sign-off keeps what the plan first proposed, for the ledger and the report', () => {
  const { dir } = repo()
  assert.equal(cli(dir, 'init', 'sc-1').status, 0)
  const page = join(dir, 'signoff.json')
  const record = chose => { writeFileSync(page, JSON.stringify(signoff({ decisions: [{ title: 'Opt-in', chose, over: 'Something else.', why: 'Nobody gets mail unasked.' }] }))); const r = cli(dir, 'signoff', page); assert.equal(r.status, 0, r.stderr) }
  record('Default false.')
  // Reworked before the human saw it: the agent's own second thought is not the human's change.
  record('Default off.')
  assert.equal(load(dir).signoff.changed, undefined)
  cli(dir, 'wait', 'contract', 'human', 'sign-off, version 2')
  record('Default true.')
  assert.deepEqual(load(dir).signoff.changed, [{ title: 'Opt-in', proposed: 'Default off.', chose: 'Default true.' }])
  // A later version keeps the first proposal, and going back to it clears the mark.
  cli(dir, 'wait', 'contract', 'human', 'sign-off, version 3')
  record('Ask on first visit.')
  assert.deepEqual(load(dir).signoff.changed, [{ title: 'Opt-in', proposed: 'Default off.', chose: 'Ask on first visit.' }])
  const run = load(dir)
  assert.equal(ledgerEntry(dir, run).decisions.signed[0].proposed, 'Default off.')
  assert.match(decisions([{ ...ledgerEntry(dir, run), started_at: '2027-01-01' }]), /chose Ask on first visit\. over Something else\., because Nobody gets mail unasked\. \(the plan first proposed Default off\.; the human changed it at sign-off\)/)
  assert.match(reportDraft({ run }), /\*\*Changed by you at sign-off, as built:\*\* Opt-in: Ask on first visit\. \(the plan first proposed: Default off\.\)/)
  cli(dir, 'wait', 'contract', 'human', 'sign-off, version 4')
  record('Default off.')
  assert.equal(load(dir).signoff.changed, undefined)
})

const quality = (flags, dispositions, { hard = [], added = 10 } = {}) => {
  const report = reportDraft({ run: { story: 'sc-1', lane: { lane: 'light', hard }, evidence: { quality: { commit: 'abc1234', lint: [], flags, dispositions, size: { files: 1, added, removed: 0, tests: 0, budget: 200, lane: 'light' } } } } })
  const [decide, evidence] = report.split('### Needs your decision')[1].split('### Evidence')
  return { decide, gate: evidence.slice(evidence.indexOf('**Quality gate**'), evidence.indexOf('**Mutation testing:**')) }
}

test('an accepted bare comment is listed under the quality gate, not among the decisions; the other accepted signals stay', () => {
  const { decide, gate } = quality({ ...bareComments('app/a.rb', [[3, '# Loads the user']]), s1: { kind: 'skipped-test' }, size: { kind: 'size' } },
    { 'app/a.rb:bare-comment': 'names the vendor quirk', s1: 'no browser on CI', size: 'one generated table' }, { hard: ['Keep the old column.'], added: 500 })
  assert.match(decide, /Size over the lane's budget.*Accepted with: one generated table/)
  assert.match(decide, /`s1`: no browser on CI/)
  assert.match(decide, /Keep the old column\./)
  assert.doesNotMatch(decide, /bare-comment|vendor quirk/)
  assert.match(gate, /3 signal\(s\), 3 accepted \(2 listed above, 1 below\)\.\n\nNew code comments without a URL, accepted as they stand:\n- `app\/a\.rb:bare-comment`: names the vendor quirk\n/)
})

test('a report whose only accepted signals are bare comments needs no decision and points below', () => {
  const { decide, gate } = quality({ c1: { kind: 'bare-comment' } }, { c1: 'x'.repeat(301) })
  assert.match(decide, /Nothing recorded needs a decision\./)
  assert.match(gate, /1 signal\(s\), 1 accepted \(listed below\)\./)
  assert.match(gate, /^- `c1`: x{299}…$/m)
})

test('without a bare comment the decision line and the count read as before, with no comment block', () => {
  const one = quality({ s1: { kind: 'skipped-test' } }, { s1: 'no browser on CI' })
  assert.match(one.decide, /^- \*\*Accepted quality signal\*\* `s1`: no browser on CI$/m)
  assert.match(one.gate, /1 signal\(s\), 1 accepted \(listed above\)\./)
  const none = quality({ s1: { kind: 'skipped-test' } }, {})
  assert.match(none.gate, /1 signal\(s\), 0 accepted \(listed above\)\./)
  assert.doesNotMatch(one.gate + none.gate, /New code comments/)
  assert.match(quality({}, {}).gate, /No signals\.$/m)
})

test('a signal is a bare comment by its flag kind, never by its id', () => {
  const { decide } = quality({ 'a.rb:bare-comment': {} }, { 'a.rb:bare-comment': 'kind missing' })
  assert.match(decide, /`a\.rb:bare-comment`: kind missing/)
})
