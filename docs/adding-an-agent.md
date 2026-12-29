# Adding an agent

Two places change. The backend passes the agent's name through as it is, so it stays as it is.

1. **Hooks.** Write `hooks/agents/<name>.mjs`, which turns that agent's hook input into events, and list it in `hooks/agents/index.mjs`. The fields of a definition are documented at the top of `index.mjs` (in Japanese, like the rest of the comments). Hooks named as in Claude Code are handled by `commonEventFor` in `lib.mjs`; write only the ones that differ.
2. **App.** Add one line to `data/Agent.kt` in `android/`, and a drawable for the logo. Until then, the list shows a terminal prompt mark and notifications show the agent's name.

Then register the hook script with the agent, with the agent's name as the last argument (`node …/agent-notifier-hook.mjs <name>`), and add the steps to [hooks/README.md](../hooks/README.md) and the agent's column to [events.md](events.md).

## Session IDs

Session IDs are treated as unique across agents and machines. Claude Code, Codex and Antigravity use UUIDs. For an agent whose IDs can collide (sequential numbers, say), make them unique in the definition's `normalize`, for example by prefixing the agent's and the machine's names.

An ID may contain only letters, digits, `_` and `-`. Events with any other character in the ID aren't sent.

## What a definition decides

- Which hook is which event, and what the body of a wait is
- What identifies a wait (the subagent and the tool), so that its answer can be matched to it
- Whether the session is one someone is sitting at
- How long the turn took and what its last message was (usually from the transcript)
- Which sessions are alive on the machine. When the agent keeps no list of its own, the definition also records them as they open
- The URL a notification opens, if the agent has one
- What to print back to the agent, if its hooks expect a reply

Decision logic belongs in functions without side effects, with tests next to the existing ones in `hooks/test/`.
