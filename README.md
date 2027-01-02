<p align="center">
  <img src="docs/icon.png" width="128" height="128" alt="">
</p>

<h1 align="center">agent-notifier</h1>

<p align="center">
  <strong>Know when your coding agents finish, get stuck, or need you.</strong><br>
  Android notifications and home screen widgets for Claude Code, Codex and Antigravity sessions, from every machine you run them on.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/Android-8.0%2B-3DDC84" alt="Android 8.0+">
  <img src="https://img.shields.io/badge/backend-Cloudflare%20Workers-F38020" alt="Backend: Cloudflare Workers">
  <img src="https://img.shields.io/badge/hooks-Node.js%2C%20no%20dependencies-5FA04E" alt="Hooks: Node.js, no dependencies">
</p>

<p align="center"><img src="docs/hero.webp" width="860" alt="Four notifications from Claude Code and Codex sessions, next to a widget listing six sessions and a widget showing usage limits"></p>

## Features

- **Three kinds of notification.** `[DONE]` when a turn that took a minute or more ends, `✋ [WAIT]` when a session stops for a permission or a question, and `🆘 [HELP]` when the agent decides on its own to call you. Each kind has its own channel and vibration. None of them makes a sound.
- **Tap to open the session.** A Claude Code notification opens that session in the Claude app when it is connected to Remote Control, and a Codex one opens it in the ChatGPT app when the machine is connected to it. That's where you answer.
- **Every session at a glance.** The widget and the app list the sessions on all your machines, waiting ones first, each with its agent's logo and workspace (and the session's title, for Claude Code). The machine name, agent and session ID together identify a session. Two agents or machines can use the same ID without sharing a row or replacing each other's notifications.
- **Notifications that clear themselves.** Answer on the computer and the `[WAIT]` on the phone goes away. A session that crashed without saying goodbye disappears from the list.
- **Only sessions someone is sitting at.** `claude -p`, the Agent SDK, `codex exec` and `agy -p` are left out. Subagents report only when they wait for you.
- **Usage limits.** A second widget shows how much of each plan's window is used, when it resets, and the projected usage at reset based on the pace at the last observation. You're notified at 90% and 100%.
- **A machine that went quiet.** An always-on machine that stops sending heartbeats gets a `[DOWN]`, and an `[UP]` when it's back.
- **Read-only on purpose.** It doesn't approve, type or end anything. That is what the agents' own remote features are for; this tells you when to open them.
- **Yours alone.** The backend runs on your own Cloudflare account and your own Firebase project. There's no shared service and no telemetry.
- **Room for another agent.** An agent is one adapter file in the hooks and one line in the app.

<table>
  <tr>
    <td width="50%" valign="top"><img src="docs/app.webp" alt="The app: a list of six sessions, one waiting and two running, above the usage of three plans"></td>
    <td width="50%" valign="top"><img src="docs/widgets.webp" alt="Two home screen widgets: sessions and usage limits"></td>
  </tr>
  <tr>
    <td valign="top"><strong>The app</strong>: sessions and usage on one screen, refreshed every 30 seconds while it's open.</td>
    <td valign="top"><strong>Widgets</strong>: the same rows on the home screen. Sessions update with each event, and everything syncs every 15 minutes.</td>
  </tr>
</table>

## What reaches the phone

| Notification | When | How it shows |
|---|---|---|
| `[DONE] workspace` | A turn that took 60 seconds or more ended | In the list, one short vibration |
| `✋ [WAIT] workspace` | The session waits for a permission or an answer | Heads-up, two vibrations |
| `⚠️ [FAIL] workspace` | The turn ended in an error | Heads-up, two vibrations |
| `🆘 [HELP] workspace` | The agent ran `agent-notify help "…"` | Heads-up, three long vibrations |
| `📣 [NOTE] workspace` | The agent ran `agent-notify note "…"` | Heads-up, two vibrations |
| `[90%] account window`, `[100%] …` | A usage window reached the threshold | Heads-up, two vibrations |
| `[DOWN] machine`, `[UP] machine` | Heartbeats stopped for 15 minutes, or came back | Heads-up for `[DOWN]`, in the list for `[UP]` |

The body shows up to 300 characters of the agent's last message or question, skipping leading whitespace. The command it wants to run is never included, since it may contain a token. Notifications are grouped by kind and by agent, so a `[WAIT]` isn't buried under finished turns.

## Supported agents

| | Claude Code | Codex | Antigravity |
|---|---|---|---|
| Finished turns | ✓ | ✓ | ✓ |
| Failed turns | ✓ | – | ✓ |
| Waiting for a permission | ✓ | ✓ | – |
| Waiting for an answer to a question | ✓ | ✓ | ✓ |
| Tap opens the session | With Remote Control | On machines connected to the ChatGPT app | – |
| Session title | ✓ | – | – |

The gaps come from what each agent exposes. [docs/events.md](docs/events.md) has the full list, per agent.

## Set up

You need a Cloudflare account (Workers and D1), a Firebase project for FCM, an Android phone, and Node.js 22 or later on each machine that runs agents (macOS or Linux; deploying the backend needs 22.19 or later). Do these in order:

1. **Backend.** Create the D1 database, set three secrets and deploy the Worker: [backend/README.md](backend/README.md).
2. **App.** Build it with your `google-services.json` and install it over USB: [android/README.md](android/README.md).
3. **Hooks.** Write a two-line config file and register the hook script with each agent, on each machine: [hooks/README.md](hooks/README.md).

One shared secret is used by all three. It, the FCM service account key, your Worker's URL and `google-services.json` stay out of this repository.

Usage limits and heartbeats are optional and are sent by something of your own: [docs/monitoring.md](docs/monitoring.md).

## Letting the agent call you

```sh
agent-notify help "I need permission to write to the production database"
agent-notify note "The upload you asked for has finished"
```

The agent runs these itself: `help` when it needs you to do something, `note` when it only wants you to know something now and goes on working. Both work from sessions the hooks ignore (`claude -p`, `codex exec`) and from plain scripts, exit with 1 when nothing could be sent, and the notification stays until you've seen it. Each `note` is its own notification, while a new `help` replaces the session's previous one. When to send is up to your instructions to the agent (`AGENTS.md`, `CLAUDE.md`), for example:

```md
When I am not at the keyboard:
- blocked on something only I can decide: run `agent-notify help "<what happened and what you need from me>"`.
- something is worth interrupting me for, but needs nothing from me: run `agent-notify note "<what happened>"`.
  What can wait for the end of the turn goes in your reply instead.
```

## How it works

```mermaid
flowchart LR
  subgraph PC["Your machines"]
    AG["Claude Code, Codex, Antigravity"] -. "hooks" .-> HK["hooks/agent-notifier-hook.mjs"]
  end
  subgraph CF["Cloudflare Workers"]
    API["backend (Hono)"] <--> D1[("D1")]
  end
  subgraph PHONE["Android"]
    SVC["FCM receiver"] --> NOTI["Notifications"]
    SVC --> WG["Widgets"]
  end
  HK -- "POST /v1/events" --> API
  API -- "FCM data messages" --> SVC
  WG -- "GET /v1/sessions, /v1/usage" --> API
  NOTI -- "tap" --> APP["Claude app / ChatGPT app"]
```

- **Hooks.** One script is registered for the agent's hooks. An adapter per agent turns what the hook was given into one of seven events (`start`, `prompt`, `wait`, `resume`, `stop`, `fail`, `end`) and posts it. It never fails the agent: it always exits with 0, and gives up after one retry at most.
- **Backend.** Keeps one row per session in D1, applies events in the order they happened rather than the order they arrived, decides whether an event is worth a notification, and sends FCM data messages. A cron trigger every five minutes looks for machines that went quiet and for notifications that couldn't be delivered.
- **App.** Turns data messages into notifications, removes the ones that no longer apply, and redraws the widgets.

```
hooks/      the hook script, the per-agent adapters, and agent-notify
backend/    the Worker: API, session state, FCM
android/    the app: notifications, widgets, the session list
docs/       events per agent, hook internals, usage and heartbeats, adding an agent
```

The app's own text (settings, channel names, the bodies of `[DOWN]` and usage notifications) and the output of `agent-notify` are in Japanese for now.

## Documentation

- [docs/events.md](docs/events.md): which hook becomes which event for each agent, when a notification is sent, and what each agent can't do
- [docs/hooks.md](docs/hooks.md): how the hook script tracks waits, sessions and turns
- [docs/monitoring.md](docs/monitoring.md): usage limits and machine heartbeats
- [docs/adding-an-agent.md](docs/adding-an-agent.md): supporting another agent
- [backend/README.md](backend/README.md): the API and the FCM messages

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md). Each part has its own tests: `node --test "test/*.test.mjs"` in `hooks/`, `npm test` in `backend/`, and `./gradlew testDebugUnitTest` in `android/`.

## License

[MIT](LICENSE).

Claude, Codex and Antigravity, and their logos shown in the app, are trademarks of their owners and aren't covered by the license. This project isn't affiliated with or endorsed by them.
