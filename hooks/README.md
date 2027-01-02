# hooks

Two scripts for the agents (Claude Code, Codex, Antigravity). They need only Node.js and have no dependencies.

- `agent-notifier-hook.mjs` is called from the agent's hooks. It sends what happened in the session to the backend's `POST /v1/events`.
- `agent-notify.mjs` is run by the agent itself to call you or to tell you something. It sends to `POST /v1/help` or `POST /v1/note`.

## Install

1. Write the configuration to `~/.config/agent-notifier/env`, with mode 600.

    ```
    AGENT_NOTIFIER_BACKEND_URL=https://agent-notifier.<subdomain>.workers.dev
    AGENT_NOTIFIER_SHARED_SECRET=<the same value as the backend>
    # Optional. The machine's name in notifications and the widget. Defaults to the host name
    AGENT_NOTIFIER_MACHINE=MacBook
    # Optional. The color that stands for this machine (#rrggbb). The app and the widget paint the machine's label with it
    AGENT_NOTIFIER_MACHINE_COLOR=#f5a9c8
    ```

    Use an HTTPS base URL with a host and an optional path. Leave out credentials, query strings and fragments. For local testing, HTTP also works on `localhost`, `127.0.0.1` and `[::1]`.

    Give each machine a distinct, stable name. The hook keeps waits, turns and live sessions separate by machine name, agent and session ID. Changing the machine name creates a separate identity, even with the same home directory.

2. **Claude Code.** Add these 11 hooks to `hooks` in `~/.claude/settings.json`. Change the path to where you put the repository.

    ```json
    {
      "hooks": {
        "SessionStart":     [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "timeout": 10 }] }],
        "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "timeout": 10 }] }],
        "PermissionRequest": [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "timeout": 10 }] }],
        "Notification":     [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "timeout": 10 }] }],
        "PostToolUse":      [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "timeout": 10 }] }],
        "PostToolUseFailure": [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "timeout": 10 }] }],
        "PostToolBatch":    [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "timeout": 10 }] }],
        "Stop":             [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "timeout": 10 }] }],
        "StopFailure":      [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "timeout": 10 }] }],
        "Interrupt":        [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "timeout": 10 }] }],
        "SessionEnd":       [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "timeout": 10 }] }]
      }
    }
    ```

3. **Codex.** Add eight hooks to `hooks` in `~/.codex/hooks.json`: `SessionStart`, `UserPromptSubmit`, `PermissionRequest`, `PreToolUse`, `PostToolUse`, `Stop`, `Interrupt` and `SessionEnd`. The shape is the same as above, with the agent's name (`codex`) as the last argument. Without a name the script assumes Claude Code.

    ```json
    "Stop": [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs codex", "timeout": 10 }] }]
    ```

    - `PreToolUse` is there to catch questions to you. Give it `"matcher": "^request_user_input(_async)?$"` so it isn't called for other tools.
    - Codex doesn't run hooks it doesn't trust. Open `/hooks` inside Codex and trust them. The trust is lost when the command changes.
    - To open sessions from the notification, connect the machine to the ChatGPT app (Connections in the ChatGPT desktop app). The script needs the `sqlite3` command to read the machine's ID.

    Codex doesn't call the `Stop` hook when `/review` ends. To be notified of that too, add `notify` to `~/.codex/config.toml`, before the first table (`[...]`). `~` isn't expanded, so use an absolute path.

    ```toml
    notify = ["node", "/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "codex"]
    ```

    `notify` takes one command. If the ChatGPT app's Computer Use has already written one (`SkyComputerUseClient` and `turn-ended`), don't replace it: append `--previous-notify` and the command as a JSON array in a string. Codex calls both.

    ```toml
    notify = ["/…/SkyComputerUseClient", "turn-ended", "--previous-notify", '["node","/path/to/agent-notifier/hooks/agent-notifier-hook.mjs","codex"]']
    ```

4. **Antigravity.** Add a named set of hooks to `~/.gemini/config/hooks.json`, with the agent's name (`agy`) as the last argument. In Antigravity's format, `SessionStart`, `PreInvocation` and `Stop` list commands directly, while `PreToolUse` and `PostToolUse` use a `matcher` to narrow them to the question tool.

    ```json
    {
      "agent-notifier": {
        "SessionStart":  [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs agy", "timeout": 10 }],
        "PreInvocation": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs agy", "timeout": 10 }],
        "PreToolUse":    [{ "matcher": "ask_question", "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs agy", "timeout": 10 }] }],
        "PostToolUse":   [{ "matcher": "ask_question", "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs agy", "timeout": 10 }] }],
        "Stop":          [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs agy", "timeout": 10 }]
      }
    }
    ```

    `/hooks` inside Antigravity shows the hooks it loaded.

5. Link the command that calls you into a directory on your `PATH`.

    ```sh
    ln -s ~/path/to/agent-notifier/hooks/agent-notify.mjs ~/.local/bin/agent-notify
    ```

On a machine without the configuration file, nothing is sent. The hook script exits with 0 whatever happens and prints nothing, except to Antigravity, whose hooks expect a reply: `{"decision":"allow"}` for PreToolUse and `{}` (change nothing) for the others.

## Calling you

```sh
agent-notify help "I need permission to write to the production database"
agent-notify note "The upload you asked for has finished"
```

- `help` is for when the agent needs you to do something, `note` for when it only wants you to know something now. They send the same content to different paths.
- It sends the machine's name, the calling agent, the current directory, the cmux workspace, the session ID (from `CLAUDE_CODE_SESSION_ID`, `CODEX_SESSION_ID` or `ANTIGRAVITY_CONVERSATION_ID`) and the URL that opens the session.
- When one agent started another, the environment has both agents' variables. The script then walks up the parent processes and sends as the nearer agent's session.
- On success it prints how many devices FCM accepted the notification for; it doesn't check that the notification appeared. On failure (no configuration, the backend can't be reached, no device accepted it) it prints the reason to standard error and exits with 1. Unlike the hooks, the caller needs to know.
- It also works from sessions nobody is sitting at (`claude -p`) and from outside an agent.

## Files

| File | Contents |
|---|---|
| `agent-notifier-hook.mjs`, `agent-notify.mjs` | Entry points |
| `decide.mjs` | Decides what to send from the waits and the turn records, without side effects |
| `turns.mjs` | The records of when each session's main turn started and stopped |
| `lib.mjs` | Parts common to every agent: configuration, what is sent, the list of live sessions, processes |
| `agents/index.mjs` | The supported agents, and the fields of an agent's definition |
| `agents/claude.mjs`, `agents/codex.mjs`, `agents/agy.mjs` | The definition of each agent |

Which hook sends what is in [docs/events.md](../docs/events.md). How the script tracks waits, sessions and turns is in [docs/hooks.md](../docs/hooks.md).

## Test

```sh
node --test "test/*.test.mjs"
```

When the PID is unknown, a session stays live through exactly seven days since the last update. Turn records also expire only after seven days. The JSON cases in `test/` define shared boundaries for the hooks, backend and Android tests. Update any copies in neighboring checkouts when changing these cases.
