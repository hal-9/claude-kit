import { test } from 'node:test'
import assert from 'node:assert/strict'
import { diagnose, render, STEP_RULES } from '../skills/story-loop/scripts/doctor.mjs'

// A machine where everything is set up; each test breaks one thing.
const healthy = (over = {}) => ({
  cwd: '/repo',
  exists: file => !over.missing?.some(part => file.includes(part)),
  read: file => file.endsWith('/.claude/settings.json') && !file.startsWith('/repo') ? JSON.stringify({ permissions: { allow: over.allow ?? STEP_RULES } }) : null,
  run(cmd, args) {
    const key = `${cmd} ${args.join(' ')}`
    if (over.run?.[key]) return over.run[key]
    if (key === 'short --version') return { ok: true, out: '5.0.0\n' }
    if (key === 'git config --get commit.gpgsign') return { ok: true, out: 'true\n' }
    if (key === 'claude plugin list') return { ok: true, out: '  ❯ savvy-flow@claude-kit\n    Version: 1.2.0\n    Status: ✘ disabled\n\n  ❯ savvy-flow@hal-9\n    Version: 1.3.0\n    Scope: user\n    Status: ✔ enabled\n' }
    if (key === 'claude auth status') return { ok: true, out: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }) }
    if (key === 'claude mcp list') return { ok: true, out: 'Checking MCP server health…\n\nfigma: https://mcp.figma.com/mcp (HTTP) - ✔ Connected\n' }
    if (args.includes('setup')) return { ok: true, out: JSON.stringify({ codex: { available: true, detail: 'codex-cli 0.166.0' }, auth: { loggedIn: true } }) }
    return { ok: true, out: '' }
  },
})
const statusOf = (results, name) => results.find(r => r.name.startsWith(name)).status

test('a set-up machine has no blockers', () => {
  const results = diagnose(healthy())
  assert.deepEqual(results.filter(r => r.status !== 'ok'), [])
  const text = render(results)
  assert.match(text, /No blockers\. Ready/)
})

test('each missing prerequisite is named with its fix', () => {
  const broken = diagnose(healthy({
    missing: ['start-story', 'modern-web-guidance'],
    run: {
      'gh auth status': { ok: false, out: 'not logged in' },
      'claude plugin list': { ok: true, out: '  ❯ savvy-flow@claude-kit\n    Version: 1.2.0\n    Status: ✘ disabled\n' },
    },
  }))
  assert.equal(statusOf(broken, 'GitHub CLI'), 'blocker')
  assert.equal(statusOf(broken, 'start-story'), 'blocker')
  assert.equal(statusOf(broken, 'modern-web-guidance'), 'blocker')
  assert.match(render(broken), /✘ GitHub CLI signed in — not signed in\n {4}for: .*\n {4}fix: Run: gh auth login/)
  assert.match(render(broken), /npx skills add GoogleChrome\/modern-web-guidance/)
  assert.match(render(broken), /3 blockers left/)

  const noLogin = diagnose(healthy({ run: { [`node ${process.env.HOME}/.claude/plugins/marketplaces/openai-codex/plugins/codex/scripts/codex-companion.mjs setup --json`]: { ok: true, out: JSON.stringify({ codex: { available: true }, auth: { loggedIn: false } }) } } }))
  assert.equal(statusOf(noLogin, 'A second model'), 'warning')

  // Inside the desktop app the CLI reports no login of its own; the board's explanations need one.
  const cliOut = diagnose(healthy({ run: { 'claude auth status': { ok: false, out: JSON.stringify({ loggedIn: false, authMethod: 'none' }) } } }))
  assert.equal(statusOf(cliOut, 'Claude CLI signed in'), 'warning')
  assert.match(render(cliOut), /claude auth login/)

  // Figma matters only for stories that link a frame: missing or signed out is a warning with the fix
  for (const out of ['browseros-neo: http://127.0.0.1:9010/mcp (HTTP) - ✔ Connected\n', 'figma: https://mcp.figma.com/mcp (HTTP) - ! Needs authentication\n']) {
    const figma = diagnose(healthy({ run: { 'claude mcp list': { ok: true, out } } }))
    assert.equal(statusOf(figma, 'Figma MCP'), 'warning', out)
    assert.match(render(figma), /claude mcp add --scope user --transport http figma https:\/\/mcp\.figma\.com\/mcp/)
  }

  const issues = diagnose({ ...healthy({ missing: ['start-story'], run: { 'short --version': { ok: false, out: '' } } }), source: 'github' })
  assert.deepEqual(issues.filter(r => r.status === 'blocker'), [])
})

test('unignored run files and signing that does not work are blockers, not warnings', () => {
  const results = diagnose(healthy({ run: {
    'git check-ignore -q .start-story/x': { ok: false, out: '' },
    'git commit-tree -S HEAD^{tree} -m story-loop signing probe': { ok: false, out: 'error: gpg failed to sign the data\n' },
  } }))
  assert.equal(statusOf(results, '.start-story/'), 'blocker')
  assert.equal(statusOf(results, 'Commits can be signed'), 'blocker')
  assert.match(render(results), /gpg failed to sign/)
  const unsigned = diagnose(healthy({ run: { 'git config --get commit.gpgsign': { ok: false, out: '' } } }))
  assert.equal(statusOf(unsigned, 'Commits can be signed'), 'warning')
})

test('Codex agents: missing ones are a warning with the install command; no Codex CLI here is fine', () => {
  const codexHome = process.env.CODEX_HOME || `${process.env.HOME}/.codex`
  assert.equal(statusOf(diagnose(healthy()), 'Codex story-loop agents'), 'ok')
  const missing = diagnose(healthy({ missing: ['worker-sol.toml'] }))
  assert.equal(statusOf(missing, 'Codex story-loop agents'), 'warning')
  assert.match(render(missing), /missing in .*agents: worker-sol\n/)
  assert.match(render(missing), /node .*codex-agents\.mjs/)
  const unused = diagnose(healthy({ missing: [codexHome] }))
  assert.equal(statusOf(unused, 'Codex story-loop agents'), 'ok')
  assert.match(render(unused), /Codex CLI not used here/)
})

test('allow rules: each lifecycle script needs its own exact rule; a missing one is a warning that names it', () => {
  assert.equal(statusOf(diagnose(healthy()), 'Allow rules'), 'ok')
  const some = diagnose(healthy({ allow: [STEP_RULES[0], 'Bash(node:*)'] }))
  assert.equal(statusOf(some, 'Allow rules'), 'warning')
  assert.match(render(some), /4 of 5 missing/)
  assert.match(render(some), /publish\.mjs:\*\)/)
  assert.doesNotMatch(render(some), new RegExp(`"${STEP_RULES[0].replace(/[()*.]/g, '\\$&')}"`))
})

test('.devloops: an error in it is a blocker, a doubt a warning, none at all is fine', () => {
  const With = devloops => diagnose({ ...healthy(), devloops: () => devloops })
  assert.equal(statusOf(diagnose(healthy()), '.devloops'), 'ok')
  const broken = With({ file: '.devloops', angles: [], problems: [{ level: 'error', where: '.devloops', what: 'does not read: line 3: a tab' }] })
  assert.equal(statusOf(broken, '.devloops'), 'blocker')
  assert.match(render(broken), /loop\.mjs config {3}\(\.devloops: does not read: line 3: a tab\)/)
  assert.equal(statusOf(With({ file: '.devloops', angles: [], problems: [{ level: 'warning', where: 'uiReview.run.readyUrl', what: 'is missing' }] }), '.devloops'), 'warning')
})

test('the compaction window is asked for under Claude Code only, and any spelling near 200k is fine', () => {
  const at = env => statusOf(diagnose({ ...healthy(), env }), 'Compaction window')
  assert.equal(at({ CLAUDECODE: '1' }), 'warning')
  assert.equal(at({ CLAUDECODE: '1', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '700000' }), 'warning')
  assert.equal(at({ CLAUDECODE: '1', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200' }), 'warning')
  for (const v of ['200000', '200k']) assert.equal(at({ CLAUDECODE: '1', CLAUDE_CODE_AUTO_COMPACT_WINDOW: v }), 'ok')
  assert.equal(at({}), 'ok')
})
