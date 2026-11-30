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
for the built map `git diff <base>...HEAD`, the tasks and findings from
`LOOP json`, and the planned map), and the output of `LOOP patterns`. Workers
never get the pattern list: it describes what was built, it does not steer it.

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
     "pattern": {"id": "service-object", "why": "why it fits here", "cost": "what it costs here"}}
  ],
  "edges": [
    {"id": "send", "from": "digest", "to": "mailer", "label": "deliver_later", "state": "new", "at": "app/services/weekly_digest.rb:21"}
  ],
  "flows": [
    {"step": 2, "title": "Monday 07:00", "path": [{"edge": "send", "text": "what travels on this hop, and why"}]}
  ],
  "decisions": [{"title": "…", "chose": "…", "over": "…", "why": "…", "basis": "proven|claim|risk", "evidence": "…"}],
  "drift": [{"what": "digest", "why": "why this differs from the signed plan"}]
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
- **Edges** carry the call as the code makes it (`PATCH /settings`,
  `deliver_later`), at most 24 characters. As built, a `new` or `changed` edge
  names the line where the call happens (`"at": "<file>:<line>"`).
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
