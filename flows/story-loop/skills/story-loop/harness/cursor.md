# On Cursor

When this session runs in Cursor (the story-loop Cursor plugin is installed),
the rules of `SKILL.md` hold with these swaps:

1. **Any model may conduct.** On one story-loop was not tested with, the hook
   hands you a warning after `LOOP init`; pass it to the human in its words.
   The run goes on.
2. **Agents are Cursor subagents named by role**, with a `story-loop-` prefix.
   They run on this chat's model. Spawn the Cursor name; the hook refuses any
   other (`generalPurpose`, `explore`, a user's own agents).

   | In this file | On Cursor |
   |---|---|
   | `worker-haiku` | `story-loop-worker-small` |
   | `worker-sonnet` | `story-loop-worker-medium` |
   | `worker-opus` | `story-loop-worker-large` |
   | `worker-opus-max` | `story-loop-worker-max` |
   | `verifier-opus` | `story-loop-verifier` |
   | `angle-opus`, `angle-sonnet` | `story-loop-angle` |
   | `advisor-fable` | `story-loop-advisor` |

   Both angle tiers run as one agent here, so the plan's smaller tier changes
   no model and saves nothing; report no saving for it.

3. **The second reviewer** is `claude -p` or `codex exec` when either is
   installed (brief and diff on stdin), the other vendor than this session's
   model where you can choose; else `story-loop-advisor`.
4. **The browser preflight applies as written**, with the MCP servers set up
   in Cursor.
