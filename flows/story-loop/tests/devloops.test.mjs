import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseYaml, readDevloops, configReport } from '../skills/story-loop/scripts/devloops.mjs'

const repoWith = (text, name = '.devloops') => { const root = mkdtempSync(join(tmpdir(), 'sl-dl-')); writeFileSync(join(root, name), text); return root }

test('the YAML subset dev-loops documents: block maps and lists, block scalars, flow collections, comments', () => {
  const doc = parseYaml([
    '# config', 'version: 1', 'autonomy:', '  stopAt:', '    - pre-approval   # a comment', '    - merge', '  humanMergeOnly: true',
    'gates:', '  draft:', '    requireCi: false', '    angles:', '      - correctness', '      - name: i18n', '        prompt: >-',
    '          Only applies when the diff', '          touches config/locales/**.', '', '          Second paragraph # not a comment.',
    '        mandatory: true', '      - name: lit', '        prompt: |', '          line one', '            indented', '',
    'tiers:', '  - { name: docs, match: { kinds: [docs, "a, b"], maxLines: 300 } }', "quoted: 'it''s'", 'empty: {}', 'nothing: ~',
  ].join('\n'))
  assert.deepEqual(doc.autonomy, { stopAt: ['pre-approval', 'merge'], humanMergeOnly: true })
  assert.equal(doc.gates.draft.requireCi, false)
  assert.equal(doc.gates.draft.angles[0], 'correctness')
  assert.equal(doc.gates.draft.angles[1].prompt, 'Only applies when the diff touches config/locales/**.\nSecond paragraph # not a comment.')
  assert.equal(doc.gates.draft.angles[1].mandatory, true)
  assert.equal(doc.gates.draft.angles[2].prompt, 'line one\n  indented\n')
  assert.deepEqual(doc.tiers, [{ name: 'docs', match: { kinds: ['docs', 'a, b'], maxLines: 300 } }])
  assert.equal(doc.quoted, "it's")
  assert.deepEqual(doc.empty, {})
  assert.equal(doc.nothing, null)
})

test('what the reader does not follow is refused with its line, never guessed', () => {
  assert.throws(() => parseYaml('a: 1\na: 2'), /line 2: the key "a" twice/)
  assert.throws(() => parseYaml('base: &b\n  x: 1\nother: *b'), /line 1: an anchor, alias or tag/)
  assert.throws(() => parseYaml('a:\n\tb: 1'), /line 2: a tab/)
  assert.throws(() => parseYaml('a: [1, 2'), /does not close/)
  assert.throws(() => parseYaml('a: 1\n   b: 2'), /indented deeper/)
})

test('readDevloops takes the angles, the worktree entries and the browser recipe, and names every problem', () => {
  const root = repoWith([
    'gates:', '  draft:', '    angles:', '      - dry', '      - name: n-plus-one', '        prompt: Look for N+1 queries.',
    '      - name: n-plus-one', '        prompt: Look for N+1 queries in views.', '      - name: off', '        prompt: x', '        enabled: false',
    '      - name: blank', '        prompt: "  "', '      - prompt: no name here',
    '  preApproval:', '    angles:', '      - name: n-plus-one', '        prompt: Something else.',
    'worktree:', '  entries:', '    - path: config/database.yml', '      mode: copy', '    - path: node_modules', '    - path: ../outside', '    - path: x', '      mode: move',
    'uiReview:', '  run:', '    command: bin/dev', '  serverLogPath: log/development.log', "  serverLogExceptionPattern: '(Error'",
  ].join('\n'))
  const c = readDevloops(root)
  assert.equal(c.file, '.devloops')
  assert.deepEqual(c.angles.filter(a => a.prompt && a.enabled).map(a => [a.gate, a.name, a.prompt]),
    [['draft', 'n-plus-one', 'Look for N+1 queries in views.'], ['preApproval', 'n-plus-one', 'Something else.']])
  assert.deepEqual(c.worktree, [{ path: 'config/database.yml', mode: 'copy' }, { path: 'node_modules', mode: 'link' }])
  assert.equal(c.uiReview.command, 'bin/dev')
  const said = c.problems.map(p => `${p.level} ${p.where}: ${p.what}`).join('\n')
  for (const expected of [/warning gates\.draft\.angles\[2\]: "n-plus-one" is listed twice/, /error gates\.draft\.angles\[4\]: "blank" has an empty prompt/,
    /error gates\.draft\.angles\[5\]: has no name/, /warning gates\.preApproval\.angles: "n-plus-one" has another prompt in gates\.draft/,
    /error worktree\.entries\[2\]: "\.\.\/outside" leaves the checkout/, /error worktree\.entries\[3\]: mode "move"/,
    /warning uiReview\.run\.readyUrl: is missing/, /error uiReview\.serverLogExceptionPattern: is not a valid pattern/])
    assert.match(said, expected)
  const report = configReport(c)
  assert.match(report, /Review angles the second review runs \(2\):\n {2}n-plus-one {2}\(gates\.draft\) {2}Look for N\+1 queries in views\./)
  assert.match(report, /Switched off \(enabled: false\): off/)
  assert.match(report, /Not run, no prompt \(dev-loops' own reviewers\): dry/)
  assert.match(report, /Problems \(8\):/)
})

test('no config, a broken one, a JSON one, and the patterns folder are each read for what they are', () => {
  const none = mkdtempSync(join(tmpdir(), 'sl-dl-'))
  assert.equal(readDevloops(none).file, null)
  assert.match(configReport(readDevloops(none)), /No \.devloops in this repository/)
  // .devloops as a folder holds the pattern catalog, not the dev-loops config.
  mkdirSync(join(none, '.devloops'))
  assert.equal(readDevloops(none).file, null)
  const broken = readDevloops(repoWith('gates:\n  draft: [unclosed'))
  assert.deepEqual(broken.angles, [])
  assert.match(broken.problems[0].what, /does not read: line 2: .*does not close: \[unclosed; story-loop takes nothing from it/)
  const json = readDevloops(repoWith(JSON.stringify({ gates: { draft: { angles: [{ name: 'sec', prompt: 'Check auth.' }] } } }), '.devloops.json'))
  assert.equal(json.file, '.devloops.json')
  assert.equal(json.angles[0].prompt, 'Check auth.')
})
