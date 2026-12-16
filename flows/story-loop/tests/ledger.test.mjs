// What the ledger measures: token kinds apart, like compared with like, working time as the union
// of what was open, the human's waits apart, and an unknown kept unknown. Deterministic fixtures.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { activeTime, summary, ledgerEntry } from '../skills/story-loop/scripts/ledger.mjs'

const at = m => `2026-01-01T00:${String(m).padStart(2, '0')}:00Z`
const ev = (m, stage, verb, to) => ({ kind: 'stage', stage, verb, ts: at(m), ...(to ? { to } : {}) })

test('active time is the union of overlapping stages; the human\'s waits are counted apart, other waits in neither', () => {
  const events = [
    ev(0, 'build', 'start'), ev(10, 'build', 'pass'),
    // three stages side by side, 10 → 30: twenty minutes of work, not fifty
    ev(10, 'second_review', 'start'), ev(12, 'test_review', 'start'), ev(14, 'verify', 'start'),
    ev(20, 'second_review', 'pass'), ev(25, 'verify', 'pass'), ev(30, 'test_review', 'pass'),
    ev(30, 'push', 'start'), ev(31, 'push', 'pass'),
    ev(31, 'report', 'start'), ev(33, 'report', 'wait', 'human'), ev(45, 'report', 'start'), ev(46, 'report', 'pass'),
    ev(46, 'review', 'start'), ev(47, 'review', 'wait', 'reviewers'), ev(59, 'review', 'start'),
  ]
  assert.deepEqual(activeTime(events), { active_ms: 35 * 60_000, human_wait_ms: 12 * 60_000 })
  assert.deepEqual(activeTime([]), { active_ms: 0, human_wait_ms: 0 })
})

test('the ledger compares like lanes and outcomes per version, with sample counts, token kinds apart and unknowns kept unknown', () => {
  const usage = (fresh, read, write, out) => ({ by_stage: { build: { input: fresh, cache_read: read, cache_write: write, output: out } } })
  const time = (active, human) => ({ active_ms: active * 60_000, human_wait_ms: human * 60_000 })
  const entries = [
    { run: 'a', factory: '0.38.0', lane: 'standard', stage: null, started_at: '2026-01-01', backs: [], usage: usage(10_000, 80_000, 6_000, 4_000), time: time(40, 10) },
    { run: 'b', factory: '0.38.0', lane: 'standard', stage: null, started_at: '2026-01-02', backs: [{}], usage: usage(30_000, 160_000, 6_000, 4_000), time: time(60, 30) },
    { run: 'c', factory: '0.38.0', lane: 'standard', stage: null, started_at: '2026-01-03', backs: [] },
    { run: 'd', factory: '0.38.0', lane: 'light', stage: 'verify', ended: true, started_at: '2026-01-04', backs: [{}], usage: usage(1_000, 2_000, 0, 1_000), time: time(5, 0) },
  ]
  const out = summary(entries)
  assert.match(out, /By version, lane and outcome \(like with like\):\n {2}0\.38\.0 · standard · done\s+3 runs · 0\.3 rounds back\/run · 200k tokens\/run \(median of 2, 1 unknown\): fresh input 13% · cache read 80% · cache write 4% · output 3% · active 60 min, human waits 30 min \(median of 2, 1 unknown\)\n {2}0\.38\.0 · light · dropped\s+1 run  · 1\.0 rounds back\/run · 4k tokens\/run \(median of 1\): fresh input 25% · cache read 50% · cache write 0% · output 25% · active 5 min, human waits 0 min \(median of 1\)/)
  // The version line keeps its total (the upper median, as before), and says how many runs it could not count.
  assert.match(out, /0\.38\.0\s+4 runs · 0\.5 rounds back\/run · 100k tokens\/run \(median of 3, 1 unknown\)/)
  assert.match(out, /Tokens \(3 runs with a transcript, 1 without\): \d[\d,]* per run, \d+% in the stages that check the work; per run: fresh input [\d,]+ · cache read [\d,]+ · cache write [\d,]+ · output [\d,]+/)
})

test('a ledger line holds counts, not the feed: it does not grow with the number of events', () => {
  const run = { id: 'r', story: 'sc-1', started_at: at(0), stages: { build: { status: 'passed' } }, findings: [], tasks: [], history: [] }
  const feed = n => Array.from({ length: n }, (_, i) => [ev(i % 59, 'build', 'start'), ev(i % 59 + 1, 'build', 'pass'), { kind: 'friction', what: 'tool', program: 'npm', ts: at(1) }]).flat()
  const size = n => JSON.stringify(ledgerEntry('/nowhere', run, { events: feed(n), now: at(59) })).length
  assert.ok(size(2000) - size(10) < 64, `10 events: ${size(10)} bytes, 2000 events: ${size(2000)} bytes`)
})
