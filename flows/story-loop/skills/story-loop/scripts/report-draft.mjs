// The report's facts, rendered from the run's state: head, plan approval, browser checks,
// quality gate, mutants, reviews, findings, CI, rounds and cleanup. The conductor used to copy
// these out of `loop.mjs json` by hand, which cost output tokens, put the whole state into its
// conversation and let a number be copied wrong. What needs judgement stays a marked slot.
// Pure: reportDraft({ run, results, flow, rated }) returns markdown.

// A slot the conductor fills. github.mjs report refuses a body that still has one.
export const SLOT = 'story-loop:fill'
const slot = what => `<!-- ${SLOT} ${what} -->`
const sha = s => String(s ?? 'none').slice(0, 7)
const cell = (s, max = 160) => { const t = String(s ?? '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim(); return t.length > max ? `${t.slice(0, max - 1)}…` : t }
const day = iso => String(iso ?? '').slice(0, 10)
const table = (head, rows) => [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map(r => `| ${r.join(' | ')} |`)].join('\n')
const code = s => (s?.added ?? 0) + (s?.removed ?? 0) - (s?.tests ?? 0)
// rated: the reviewer's rating, by finding id, where triage lowered it.
const severity = (f, rated, none) => rated[f.id] ? `${f.severity} (reviewer: ${rated[f.id]})` : f.severity ?? none

const bare = (q, id) => q.flags?.[id]?.kind === 'bare-comment'

function decide(run, rated) {
  const out = []
  const q = run.evidence?.quality
  if (q?.size?.budget != null && code(q.size) > q.size.budget)
    out.push(`- **Size over the lane's budget:** ${code(q.size)} lines of code against ${q.size.budget} (${q.size.lane} lane), ${q.size.tests} more in tests.${q.dispositions?.size ? ` Accepted with: ${cell(q.dispositions.size, 300)}` : ''}`)
  for (const [id, why] of Object.entries(q?.dispositions ?? {})) if (id !== 'size' && !bare(q, id)) out.push(`- **Accepted quality signal** \`${id}\`: ${cell(why, 300)}`)
  for (const h of run.lane?.hard ?? []) out.push(`- **Hard decision, as built:** ${cell(h, 300)}`)
  for (const c of run.signoff?.changed ?? []) out.push(`- **Changed by you at sign-off, as built:** ${cell(c.title)}: ${cell(c.chose, 200)} (the plan first proposed: ${cell(c.proposed, 200)})`)
  if (run.copilot?.state && run.copilot.state !== 'reviewed') out.push(`- **Copilot review:** ${run.copilot.state}`)
  const parked = (run.findings ?? []).filter(f => f.verdict === 'parked')
  const open = (run.findings ?? []).filter(f => ['open', 'fix_requested'].includes(f.verdict))
  const rows = f => [f.id, severity(f, rated, ''), cell(f.title), cell(f.note, 240)]
  return [
    out.length ? out.join('\n') : null,
    parked.length ? `**Parked findings**\n\n${table(['id', 'severity', 'what', 'why parked, and a first step'], parked.map(rows))}` : null,
    open.length ? `**Findings left open**\n\n${table(['id', 'severity', 'what', 'note'], open.map(rows))}` : null,
    !out.length && !parked.length && !open.length ? 'Nothing recorded needs a decision.' : null,
  ].filter(Boolean).join('\n\n')
}

function browser(run, results) {
  const v = run.stages?.verify ?? {}
  if (v.status === 'skipped') return `**Browser:** skipped (${cell(v.reason, 300)}).`
  const env = v.request?.environment
  const rows = Array.isArray(results?.results) ? results.results : []
  if (!rows.length) return '**Browser:** no results recorded.'
  const pass = rows.filter(r => r.verdict === 'pass').length
  const unlinked = (v.provenance ?? env?.provenance) === 'unlinked'
  return [
    `**Browser, ${pass} of ${(run.checks ?? rows).length} approved checks pass** (${env?.kind ?? 'unknown'} at \`${env?.url ?? '?'}\`, on \`${sha(v.commit ?? v.request?.commit)}\`, request \`${cell(v.request?.id, 40)}\`).${unlinked ? ' **This environment is not tied to the reviewed code: the browser checks were not run against the reviewed commit.**' : ''}`,
    table(['check', 'step', 'verdict', 'seen'], rows.map(r => [r.id, r.step ?? '', `${r.verdict}${r.carried ? ' (carried)' : ''}`, cell(r.note)])),
  ].join('\n\n')
}

function quality(run) {
  const q = run.evidence?.quality
  if (!q) return '**Quality gate:** no results recorded.'
  const lint = (q.lint ?? []).map(l => `\`${cell(l.command, 120)}\`${l.code === 0 || l.code === undefined ? '' : ` (exit ${l.code})`}`)
  const flags = Object.keys(q.flags ?? {})
  const accepted = Object.entries(q.dispositions ?? {})
  const comments = accepted.filter(([id]) => bare(q, id)).map(([id, why]) => `- \`${id}\`: ${cell(why, 300)}`)
  const above = accepted.length - comments.length
  const where = !comments.length ? 'listed above' : above ? `${above} listed above, ${comments.length} below` : 'listed below'
  return `**Quality gate** (on \`${sha(q.commit)}\`): ${lint.length ? lint.join('; ') : q.no_lint ? `no lint (${cell(q.no_lint)})` : 'no lint command'}. ` +
    `${q.size ? `${q.size.files} files, ${code(q.size)} lines of code${q.size.budget == null ? '' : ` against a budget of ${q.size.budget}`}, ${q.size.tests} in tests. ` : ''}` +
    `${flags.length ? `${flags.length} signal(s), ${accepted.length} accepted (${where}).` : 'No signals.'}` +
    (comments.length ? `\n\nNew code comments without a URL, accepted as they stand:\n${comments.join('\n')}` : '')
}

function mutants(run) {
  const m = run.evidence?.mutants
  if (!m) return '**Mutation testing:** no results recorded.'
  const per = {}
  for (const [id, outcome] of Object.entries(m.outcomes ?? {})) {
    const file = id.replace(/:\d+:[0-9a-f]+$/, '')
    per[file] ??= {}
    per[file][outcome] = (per[file][outcome] ?? 0) + 1
  }
  const other = c => Object.entries(c).filter(([k]) => !['killed', 'survived'].includes(k)).map(([k, n]) => `${n} ${k}`).join(', ')
  const rows = Object.entries(per).map(([file, c]) => [`\`${file}\``, `${c.killed ?? 0} of ${(c.killed ?? 0) + (c.survived ?? 0)}`, other(c)])
  const counts = ['invalid', 'timeout', 'skipped', 'inconclusive', 'infra', 'unverified'].filter(k => m[k]).map(k => `${m[k]} ${k}`)
  const accepted = Object.entries(m.dispositions ?? {}).map(([id, why]) => `- \`${id}\`: ${cell(why, 300)}`)
  return [
    `**Mutation testing** (${m.lane ?? 'standard'} lane): ${m.killed ?? 0} of ${m.valid ?? 0} valid mutants killed, ${m.survived ?? 0} survived${counts.length ? `; ${counts.join(', ')}` : ''}.`,
    rows.length ? table(['file', 'killed of valid', 'not counted'], rows) : null,
    accepted.length ? `Accepted as they stand:\n${accepted.join('\n')}` : null,
    m.outside?.length ? `Outside the runner (covered by tests and the browser, or not at all: say which): ${m.outside.map(f => `\`${f}\``).join(', ')}.` : null,
  ].filter(Boolean).join('\n\n')
}

function reviews(run, rated) {
  const answered = {}
  for (const v of run.reviews ?? []) for (const [angle, status] of Object.entries(v.angles ?? {})) answered[angle] = status
  const by = {}
  for (const f of run.findings ?? []) (by[f.verdict ?? 'open'] ??= []).push(f)
  const order = ['fixed', 'duplicate', 'parked', 'rejected', 'fix_requested', 'open']
  const named = new Set(['rejected', 'parked'])
  const lines = order.filter(v => by[v]?.length).map(v => named.has(v)
    ? `- ${by[v].length} ${v}:\n${by[v].map(f => `  - ${f.id} (${f.source ?? '?'}, ${severity(f, rated, '?')}) ${cell(f.title, 110)}: ${cell(f.note, 200)}`).join('\n')}`
    : `- ${by[v].length} ${v}: ${by[v].map(f => v === 'fixed' && rated[f.id] ? `${f.id} ${severity(f, rated)}` : f.id).join(', ')}`)
  const rounds = run.stages?.second_review?.attempt ?? 1
  // The second reviewer is the last answer that is not an angle's or the loop's own "does not apply".
  const reviewer = (run.reviews ?? []).findLast(v => !/^(?:angles?(?:[-_].*)?|loop)$/.test(v.reviewer))?.reviewer ?? run.reviewer ?? 'unknown'
  return [
    `**Reviews:** second review by \`${reviewer}\`${reviewer === 'codex' ? ' (another vendor)' : ''} over ${rounds} round(s)` +
      `${Object.keys(answered).length ? `; angles: ${Object.entries(answered).map(([a, s]) => `${a} (${s})`).join(', ')}` : ''}` +
      `${run.copilot?.review ? `; Copilot reviewed \`${sha(run.copilot.review.commit)}\`` : ''}.`,
    lines.length ? `Findings:\n${lines.join('\n')}` : 'No findings.',
  ].join('\n\n')
}

function ci(run) {
  const c = run.ci
  if (!c) return '**Required CI:** not read yet (github.mjs ci).'
  const from = c.policy?.manual ? "the human's list" : (c.policy?.sources ?? []).join(' and ') || 'unknown'
  const names = (c.required ?? []).map(r => `\`${typeof r === 'string' ? r : r.name ?? r.context ?? '?'}\``).join(', ')
  return `**Required CI:** ${c.state} on \`${c.base}\` at \`${sha(c.sha)}\`${names ? `: ${names}` : ''} (required set from ${from}).`
}

function rounds(run) {
  // A round back restarts every later stage, so only the stages that do the work are worth naming.
  const again = ['build', 'quality', 'test_review', 'verify', 'second_review'].map(id => [id, run.stages?.[id] ?? {}]).filter(([, s]) => (s.attempt ?? 1) > 1).map(([id, s]) => `${id.replace('_', ' ')} ${s.attempt}`)
  const back = (run.history ?? []).filter(h => h.from && h.to).map(h => `- ${h.from} → ${h.to}${h.human ? ' (human)' : ''}: ${cell(h.reason, 220)}`)
  return [`**Rounds:** ${again.length ? again.join(', ') : 'every stage passed on its first attempt'}.`, back.length ? back.join('\n') : null].filter(Boolean).join('\n')
}

function cleanup(run) {
  const later = (run.cleanup ?? []).map(k => `- Later, ${k.id} (from ${k.from}): ${cell(k.what, 300)} When: ${cell(k.when, 200)}. ${k.no_issue ? `No issue: ${cell(k.no_issue, 200)}` : `Cost: ${cell(k.cost, 200)}`}`)
  return [slot('what this change removed, one line each, or "Nothing removed."'), ...later].join('\n')
}

export function reportDraft({ run, results = null, flow = null, rated = {} }) {
  const head = run.pushed?.sha ?? run.ci?.sha ?? run.stages?.second_review?.commit
  const approval = run.signoff?.approval
  const mermaid = flow && (flow.match(/```mermaid\n([\s\S]*?)```/)?.[1] ?? flow).trim()
  return [
    `## story-loop report · ${run.story} · head \`${sha(head)}\``,
    slot('one paragraph: what this change does, in the words of the story'),
    "> The ticks below come from an agent's run, not a human review. Another developer approves; a human merges.",
    '### Needs your decision',
    decide(run, rated),
    slot('which files to read first, in order, and why'),
    mermaid ? `### Flow\n\n\`\`\`mermaid\n${mermaid}\n\`\`\`\n\n${slot('what changed in the flow chart, one or two lines')}` : null,
    '### Evidence',
    `**Plan approval:** ${approval ? `${approval.via === 'board' ? "the human's click on the board" : `recorded from chat: ${slot('quote their words')}`} (version ${run.signoff.revision}, ${day(approval.at)})` : 'none recorded'}; ${run.lane?.lane ?? 'no'} lane${run.lane?.flag ? `, behind the flag \`${run.lane.flag}\`` : ', no feature flag'}.`,
    browser(run, results),
    quality(run),
    mutants(run),
    reviews(run, rated),
    ci(run),
    rounds(run),
    '### Tests this story added',
    slot('per test file: the behaviour it protects; then what was left untested on purpose'),
    '### Cleanup',
    cleanup(run),
  ].filter(Boolean).join('\n\n') + '\n'
}
