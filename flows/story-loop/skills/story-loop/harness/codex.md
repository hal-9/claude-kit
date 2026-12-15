# On Codex CLI

When this session runs in Codex CLI (its model is a `gpt-` model), the rules of `SKILL.md`
hold with these swaps:

1. **You run on gpt-6 Sol or Astra**, not Opus. On any other model the hook
   warns the human when the run starts; the run goes on.
2. **Install the agents once** (Codex does not load this plugin's agents):
   `node ${CLAUDE_SKILL_DIR}/scripts/codex-agents.mjs`. It writes them to
   `$CODEX_HOME/agents` (default `~/.codex/agents`). Run it again after
   updating story-loop.
3. **Every agent name in this file maps to its Codex agent.** Spawn the Codex
   name; the hook refuses any other.

   | In this file | On Codex |
   |---|---|
   | `worker-haiku` | `worker-luna` |
   | `worker-sonnet` | `worker-astra` |
   | `worker-opus` | `worker-sol` |
   | `worker-opus-max` | `worker-sol-max` |
   | `verifier-opus` | `verifier-sol` |
   | `angle-opus` | `angle-sol` |
   | `angle-sonnet` | `angle-astra` |
   | `advisor-fable` | `advisor-sol` |

4. **The second reviewer is Claude**, the other vendor here. Use reviewer 2 in
   the second review with `claude -p` (brief and diff on stdin), not the Codex
   companion. Only without Claude Code installed fall back to `advisor-sol`.
