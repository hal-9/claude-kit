# The map: how the feature is built, at a glance

The human reviews the structure, not the lines: which components exist, why
each sits where it does, how a request travels, what was decided and what it
cost. The map is that review surface. It is written twice with one shape:

- **planned**, at the contract, inside the sign-off page (`"map"` in
  `signoff.json`): what will be built. The human approves it.
- **as built**, at the report, with the walkthrough
  (`LOOP walkthrough <file> --map <map.json>`): what was built. The board
  shows it first; a component opens its code.

`story-loop:advisor-fable` writes it, job `map`. Give it: the description (and
for the built map the path `LOOP diff` prints, the path of the run's state
`.start-story/active.json` to read `tasks` and `findings` from, and the planned
map), and the output of `LOOP patterns`. When `.start-story/<story>/map.json`
already exists for an earlier commit on this branch (e.g. after a fix round),
give it the existing `map.json` and the delta patch (`LOOP diff --since
<prev_commit>`) instead of rebuilding from scratch: it reads only the files
touched by the delta and updates the affected nodes, edges, flows, decisions
and drift. Workers
never get the catalog: it describes what was built, it does not steer it.

`LOOP patterns` prints the catalog as an index, cut down to what can apply:
the repository's stack (Rails, React, Hotwire), and the areas the story
touches. With a diff it reads the areas from the changed files; at the
contract there is none, so name them: `LOOP patterns --areas data,async`
(`structure`, `data`, `async`, `api`, `frontend`, `a11y`, `security`,
`performance`, `testing`, `observability`). A repository adds its own entries
in `.devloops/patterns.json`; they show as `(house)` and win over a built-in
entry of the same id.

```json
{
  "lead": "one or two sentences: how the feature is built",
  "layers": ["Client", "Entry points", "Domain", "Data & outside"],
  "nodes": [
    {"id": "digest", "name": "WeeklyDigest", "kind": "Service object", "layer": 2, "state": "new",
     "files": ["app/services/weekly_digest.rb"],
     "what": "what it does for this feature, one sentence",
     "why": "why it sits here and not elsewhere",
     "precedent": {"file": "app/services/invoice_summary.rb", "text": "what is the same"},
     "pattern": {"id": "service-object", "why": "why it fits here", "cost": "what it costs here"},
     "practices": [{"id": "eager-loading", "state": "follows", "how": "where the code follows it, one sentence"},
                   {"id": "bounded-lists", "state": "breaks", "how": "where it breaks it, and whether on purpose"}]}
  ],
  "edges": [
    {"id": "send", "from": "digest", "to": "mailer", "label": "deliver_later", "state": "new", "at": "app/services/weekly_digest.rb:21"}
  ],
  "flows": [
    {"step": 2, "title": "Monday 07:00", "path": [{"edge": "send", "text": "what travels on this hop, and why"}]}
  ],
  "decisions": [{"title": "…", "chose": "…", "over": "…", "why": "…", "basis": "proven|claim|risk", "evidence": "…"}],
  "drift": [{"what": "digest", "why": "why this differs from the signed plan"}],
  "gaps": [{"node": "digest", "name": "what you would call it", "why": "why it matters here"}]
}
```

- **An overview, not an inventory.** At most 12 nodes. Group files into the
  component a developer would name (a controller with its views is one node
  when the views only follow). Include the untouched neighbours the feature
  talks to (`"state": "existing"`): a new thing is judged by what it sits next
  to.
- **`layers`** are the columns, left to right the way a request travels. Use
  the words this codebase uses.
- **`state`**: `new`, `changed`, `existing`. As built, a `new` or `changed`
  node names its changed files, and every changed file is in exactly one node
  (test files are listed under the walkthrough's `tests` instead).
- **`why`** answers "why here": the alternative place it could have gone, and
  why not. "It belongs here" is not a reason.
- **`precedent`** points at a file that already does it this way. Search for
  one before you invent a shape; when there is none, leave it out and say in
  `why` that this is the first of its kind here.
- **`pattern`** only from `LOOP patterns`, only when it truly applies, and
  always with what it costs **here**. No pattern is a fine answer; most
  components have none. A pattern whose cost you cannot name is a label.
- **`practices`** are the rules from the same index that matter most for this
  component, at most four: `follows` with where, or `breaks` with where and
  whether it was on purpose. Do not list every rule the code happens to
  follow; name the ones a reviewer would ask about. Say `breaks` when it does:
  the board marks the component, and a break nobody chose is a finding (on the
  built map: add it with `LOOP put findings`, source `map`).
- **`gaps`**: when a component has a recognisable shape or follows a rule the
  index has no entry for, do not force the nearest label. Name it under
  `gaps`. The ledger counts gaps across runs; one seen twice is an entry worth
  writing in `.devloops/patterns.json`.
- **Edges** carry the call as the code makes it (`PATCH /settings`,
  `deliver_later`), at most 24 characters. As built, a `new` or `changed` edge
  names the line where the call happens (`"at": "<file>:<line>"`).
- **Limits** in characters: `lead` 280; a layer 24; a node's `name` 40,
  `kind` 32, `what` 160, `why` 200; precedent `text`, pattern `why` and
  `cost`, practice `how` and a hop's `text` 200; a flow's `title` 60; a
  decision's `title` 80, `chose` and `over` 200 each, `why` 240, `evidence`
  300; drift `why` 240; a gap's `name` 60 and `why` 200. Also at most 8
  decisions and 6 gaps.
- **Flows**: one per Test Step, each a path over the edges with a sentence per
  hop. This is how the reader sees a request travel.
- **`decisions`** (built map): what was chosen and what it was chosen over.
  `proven` only with evidence, as in the walkthrough.
- **Keep the planned ids.** The built map uses the same node ids as the plan.
  `LOOP walkthrough` compares the two: a component or call that was not
  planned, or a planned one that was not built, is refused until `drift` says
  why. Do not explain drift away: when the reason is "it was easier", the fix
  is to build what was signed, or to ask the human.

`LOOP signoff` and `LOOP walkthrough` refuse a map that breaks these rules and
name what to fix.
