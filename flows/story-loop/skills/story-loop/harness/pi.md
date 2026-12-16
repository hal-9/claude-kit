# On pi

When this session runs in pi (the story-loop pi package is installed:
`pi install <path to flows/story-loop>`), the rules of `SKILL.md` hold with these swaps:

1. **Any model may conduct.** On one story-loop was not tested with (anything
   but Opus or gpt-6 Sol/Astra) the hook warns the human; the run goes on.
2. **Agents are started with the `story_loop_agent` tool** (`agent`,
   `description`, `task`), not the Agent tool. They are named by role: the
   human picks each role's model in `~/.pi/agent/story-loop.json`
   (`{ "models": { "advisor": "<provider>/<model>" } }`); a role without one
   runs on this session's model. Use the role name; the hook refuses any other.

   | In this file | On pi |
   |---|---|
   | `worker-haiku` | `worker-small` |
   | `worker-sonnet` | `worker-medium` |
   | `worker-opus` | `worker-large` |
   | `worker-opus-max` | `worker-max` |
   | `verifier-opus` | `verifier` |
   | `angle-opus`, `angle-sonnet` | `angle` |
   | `advisor-fable` | `advisor` |

   Both angle tiers run as one agent here, so the plan's smaller tier changes
   no model and saves nothing; report no saving for it.

3. **An agent's report comes back as the tool's result**: the call waits for
   it. Start independent agents in one turn so pi runs them side by side.
4. **No question dialog.** Ask the human in your reply, or point them at the
   board's sign-off page; wait for their answer before going on.
5. **The second reviewer** is `claude -p` or `codex exec` when either is
   installed (brief and diff on stdin), the other vendor than this session's
   model where you can choose; else `advisor`.
6. **The browser.** pi has no MCP, so the browser preflight's Chrome and
   BrowserOS tools are missing. Ask the human whether the verifier may use
   Playwright through its CLI (`npx playwright` or `playwright-cli`) and
   brief it with those commands; if not, the preflight's step 3 applies.
