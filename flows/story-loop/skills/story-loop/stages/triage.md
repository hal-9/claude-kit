# Triage: one defect, one finding, and who judges it

Used by the second review (`stages/second_review.md`), fix comments
(`stages/fix_comments.md`) and the human review (`stages/human_review.md`).

**One defect, one finding.** Before triage, merge what several sources found:
the reviewer, an angle, the quality gate, a surviving mutant, and in later
stages Copilot and the human reviewers can name the same defect. Keep one
canonical finding and mark each repeat `LOOP finding <id> duplicate --of <canonical>`:
the repeat keeps its `sources`, and the canonical finding's verdict answers for
both. A source finding is never deleted: `put findings` refuses a list that
drops one, even with `--replace`; a withdrawal is a `rejected` verdict with the
reason. The board and the ledger
then count defects, not echoes. A Copilot or human comment that repeats a
finding still gets its own finding with its `comment` id (the stages account
for comments one by one); its verdict and note point at the first one.

**Who judges.** You triage minor findings, nits and questions yourself. When
any finding claims to be a `blocker` or `major`, or you are about to reject
or park one of those, start `story-loop:advisor-fable` with job `triage`, the
findings and the diff, and follow its verdicts: whether a claimed defect is
real is where one wrong call costs a build round or ships a bug. The human is
not asked which findings to fix. The bar for another round: a `blocker` or
`major` this change introduced goes back to build; a `minor` only when its fix
is small and clear and a round is going back anyway; everything else is
`rejected` with the reason or `parked` for the human review. The same holds in
fix comments and human review.

Triage every finding against the actual code: the reviewers' findings are
already recorded, so give each its verdict with `LOOP finding <id> <verdict> "<note>"`
(`--commit <sha>` for a fix, `--severity <s>` when triage changes it). Findings
from elsewhere (the browser, your own reading) are added with
`LOOP put findings '[…the whole list…]'`.
`severity` is `blocker`, `major`, `minor`, `nit` or `question`; `introduced`
says whether this change caused it.

| Verdict | When | What happens |
| --- | --- | --- |
| `fix_requested` | a real defect with one clear fix | goes back to build; becomes `fixed` with `"commit":"<sha>"` once the fix is in |
| `rejected` | wrong, a nit, or a pre-existing defect outside this change | `note` says why; a blocker is rejected only with the evidence that it is wrong |
| `parked` | a design choice or a scope question for the human | the run goes on without asking; the report lists it first and the human decides at review; never for a blocker |

A regression this change introduced is never out of scope because the Test
Steps did not mention it. A pre-existing defect is noted in the report as a
follow-up, not fixed here: reject it with `--introduced no` (`LOOP finding <id>
rejected "<note>" --introduced no`), and the report stage gives it a cleanup
entry (`stages/report.md`).
