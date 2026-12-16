// The eval harnesses themselves: what they count and what they refuse. Offline: fixtures, a local
// bare remote, fake executables; never a model or a remote service.
import { test } from 'node:test'
import assert from 'node:assert/strict'

test('controller: an eligible publish and its same-SHA retry make exactly one git push, counted from real invocations', async () => {
  const { directed } = await import('../evals/controller.mjs')
  const r = directed()
  assert.equal(r.ok, true, r.why)
  assert.deepEqual(r.pushes, { publish: 1, retry: 0 }, 'one push for the publish, none for the retry')
  assert.equal(r.redundant, 1, 'a deliberate extra git push inside the counted scope moves the counter')
  assert.equal(r.outside, 0, 'a git push outside the publish operation is not counted')
})

test('graders: a selection is resolved by id before anything runs, and an unknown or empty one is refused', async () => {
  const { runCases } = await import('../evals/graders/run.mjs')
  const ran = []
  const good = id => () => { ran.push(id); return { id, category: 'c', kind: 'loop', variants: [{ variant: 'ok', expected: 'accept', verdict: 'accept', why: null }, { variant: 'bad', expected: 'reject', verdict: 'reject', why: 'x' }] } }
  const cases = [['a', good('a')], ['b', good('b')]]
  const one = await runCases({ only: 'b', cases })
  assert.deepEqual(ran, ['b'], 'only the selected case factory runs')
  assert.deepEqual(one.cases.map(c => c.id), ['b'])
  await assert.rejects(runCases({ only: 'nope', cases }), /no grader case "nope"; the cases are a, b/)
  await assert.rejects(runCases({ only: '', cases }), /--case needs a case id; the cases are a, b/)
  assert.deepEqual(ran, ['b'], 'a refused selection runs nothing')
})

test('graders: a grader that throws is an infrastructure error that fails the run, never a rejection', async () => {
  const { runCases } = await import('../evals/graders/run.mjs')
  const report = await runCases({ cases: [
    ['broken', () => { throw new Error('ENOENT: fixture missing') }],
    ['variant-error', () => ({ id: 'variant-error', category: 'c', kind: 'app', variants: [{ variant: 'ok', expected: 'accept', verdict: 'accept', why: null }, { variant: 'bad', expected: 'reject', verdict: 'error', why: 'grader error: boom' }] })],
  ] })
  assert.equal(report.metrics.errors, 2, JSON.stringify(report.metrics))
  assert.equal(report.metrics.false_acceptance, 0)
  assert.equal(report.metrics.known_bad, 0, 'an errored variant is not counted as a caught fault')
  const broken = report.cases.find(c => c.id === 'broken')
  assert.equal(broken.gate, false); assert.match(broken.error, /ENOENT/)
})

test('graders CLI: --case with no id exits non-zero and runs no case', async () => {
  const { spawnSync } = await import('node:child_process')
  const r = spawnSync('node', ['evals/run.mjs', 'graders', '--case'], { cwd: new URL('..', import.meta.url), encoding: 'utf8' })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /--case needs a case id/)
})
