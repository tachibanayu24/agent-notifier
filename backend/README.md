# backend

A Cloudflare Worker (Hono) with D1. It receives events from the hooks, keeps the state of each session, and sends to Android through FCM. A cron trigger every five minutes looks for machines whose heartbeats stopped and for notifications that couldn't be delivered.

## Deploy

```sh
npm install
npx wrangler d1 create agent-notifier     # write the database_id it prints into wrangler.toml
npm run migrate:remote
npx wrangler secret put SHARED_SECRET             # make one with: openssl rand -hex 32
npx wrangler secret put FCM_PROJECT_ID
npx wrangler secret put FCM_SERVICE_ACCOUNT_JSON  # the service account's JSON, on one line
npm run deploy
```

The service account needs permission to send FCM messages for the Firebase project the app is registered in.

When a change adds a migration, run both `npm run migrate:remote` and `npm run deploy`, in that order.

To run it locally, copy `.dev.vars.example` to `.dev.vars`, fill in the values, and run `npm run migrate:local` and `npm run dev`.

## Test

```sh
npm test           # decision logic (src/events.ts, src/usage.ts, src/heartbeat.ts), applying to D1 (src/sessions.ts) and routes (src/index.ts); D1 is an in-memory SQLite and FCM is faked
npm run typecheck
```

## API

`/v1/*` requires `Authorization: Bearer <SHARED_SECRET>`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | Liveness check, without authentication |
| POST | `/v1/devices/register` | The app registers its FCM token: `{device_id, fcm_token, name}` |
| POST | `/v1/events` | The hooks send an event |
| POST | `/v1/help` | The agent calls you: `{machine, cwd, message}`, and optionally `agent`, `workspace`, `session_id`, `url` |
| GET | `/v1/sessions` | The app and the widget read the list of sessions |
| POST | `/v1/usage` | The collecting machine sends the usage of each account |
| GET | `/v1/usage` | The app, the widget and other machines read the usage |
| POST | `/v1/heartbeat` | A watched machine sends a heartbeat: `{machine}` |
| DELETE | `/v1/heartbeat/<machine>` | Stops watching a machine |

### `POST /v1/events`

```json
{
  "id": "a UUID per event",
  "machine": "MacBook",
  "agent": "claude",
  "session_id": "…",
  "event": "stop",
  "at": 1797140000000,
  "cwd": "/path/to/project",
  "workspace": "workspace title",
  "name": "session title",
  "url": "https://claude.ai/code/session_…",
  "message": "the last message",
  "turn_seconds": 600,
  "alive": {"claude": ["IDs of the Claude Code sessions alive on that machine"], "codex": [], "agy": []}
}
```

`event` is one of `start`, `prompt`, `wait`, `resume`, `stop`, `fail`, `end`. `id`, `agent`, `at`, and everything from `workspace` on are optional.

- `id` identifies the event (up to 64 characters). A retry uses the same value. An event with the same ID as the last one applied is dropped, and `applied` in the response is false. Without an `id`, an event with the same `event` and `at` is taken as a retry.
- `at` is when the event happened on the hook's side, in milliseconds. Events of a session are applied in this order, not the order they arrive, and older ones are dropped (`applied` is false). Without it, the time of arrival is used. The time of an event that arrives for a session with no row (ended, removed from the list, or not created yet) is kept in `absent_sessions` for a day, and no row is created from an earlier event.
- `alive` lists, per agent, the IDs of the sessions alive on the machine. For each agent present, rows that aren't in the list and have only received events earlier than `at` are removed. Leave out an agent whose list isn't known.
- `session_id` holds letters, digits, `_` and `-` only (rejected otherwise), so that it can't collide with the keys of other notifications (`machine:…`, `usage:…`).
- `url` is accepted only when it starts with `https://` and is ASCII.
- A row that has received no event for seven days is removed.
- Length limits: `machine` 80 and `session_id` 200 (rejected beyond that), `workspace` and `name` 120, `cwd` 1000, `url` 500 characters.

`agent` is the name of the agent running the session (`claude`, `codex`, `agy`). The backend keeps no list of agents: anything up to 32 characters of lowercase letters, digits and hyphens is stored and returned as it is.

### `GET /v1/sessions`

Waiting sessions come first, then running (`working`), then idle.

```json
{
  "now": 1797140000000,
  "sessions": [
    {"session_id": "…", "machine": "MacBook", "agent": "claude", "workspace": "…", "name": "…", "cwd": "…",
     "state": "working", "since": 1797139000000, "url": "https://claude.ai/code/session_…"}
  ]
}
```

### `POST /v1/usage`, `GET /v1/usage`

`GET` returns what was posted, with `now` and `updated_at` added.

```json
{
  "accounts": [
    {"name": "claude", "plan": "Max",
     "windows": [{"label": "7d", "scope": "Fable", "used": 41, "resets_at": 1797616800000}],
     "extras": [{"label": "credits", "value": "62,274"}],
     "notice": "last-known numbers", "updated_at": 1797140000000}
  ]
}
```

`label` is the length of the window (`5h`, `7d`), `scope` is what it covers (a model's name, for example; null for the overall window), `used` is the percentage used, and `resets_at` is when the window resets, in milliseconds. `notice` is a reason not to take the numbers at face value, and `updated_at` is when the numbers were taken, in milliseconds. `plan`, `scope`, `resets_at`, `extras`, `notice` and `updated_at` are optional.

There is one set of usage for everything, replaced by whatever arrives. Pick one machine to send it.

## FCM messages

Only data messages are sent.

| `type` | Contents | Priority |
|---|---|---|
| `notify` | `kind`, `title`, `body`, `url`, `session_id`; `agent` for a session's notification and for `[HELP]`; `at` for a session's notification and for `[DOWN]` and `[UP]` | high |
| `sync` | `session_id`, `state` (`working`, `waiting`, `idle`, `ended`, `unchanged`), `at`, `ended` | normal |

`at` is when the event behind the message happened. FCM doesn't guarantee order, so the app doesn't remove a wait notification that a later event produced. `ended` is the comma-separated IDs of the sessions that left the list with this event; the app removes their wait notifications. FCM data is limited to 4096 bytes, so what doesn't fit in one message, and what was found together with a notification, goes in separate `sync` messages. A `sync` whose `state` is `unchanged` carries only `ended`.

A `sync` that only makes the widgets reload the list gets a `collapse_key` and a TTL of 15 minutes, so that only the last one arrives after the phone was unreachable. One that carries `ended`, or follows a wait or a failure, removes a notification on the phone and gets neither.

### Kinds and keys

The `kind` of a `notify` is `done` (finished), `wait` (needs you) or `help` (the agent called). The app makes each stand out differently. `session_id` is the unit notifications are collected by: one with the same value and the same `kind` replaces the previous one, and a `done` removes the `wait` with the same value. `help` is never removed this way.

| Notification | `kind` | `session_id` |
|---|---|---|
| `✋ [WAIT]`, `⚠️ [FAIL]`, `[DONE]` | `wait`, `wait`, `done` | The session's ID |
| `🆘 [HELP]` | `help` | The session's ID, or `help:<machine>:<directory>` when called from outside a session (a directory longer than 200 characters is cut and gets a hash) |
| `[DOWN]`, `[UP]` | `wait`, `done` | `machine:<machine>` |
| `[90%]`, `[100%]` | `wait` | `usage:<account>:<label>`, with `:<scope>` when the window has one |

### Retries

When FCM answers 429 or 5xx, or can't be reached, the message is sent again to the devices it didn't reach.

- What `/v1/events` sends is retried once, after the response has been returned, 10 seconds later (or after `Retry-After`, up to 15 seconds). If a longer wait is needed, as with a 429 without `Retry-After`, it isn't retried there.
- A session's notification that still reached no device is kept in `sessions.unsent` and sent again by the sweep every five minutes, after the time `Retry-After` asked for. When the next event for that session arrives, it is no longer needed and is discarded.
- `[UP]` that reached no device is kept in `heartbeats.unsent` and sent again with the next heartbeat. `[DOWN]` is sent again on the next sweep.
- `/v1/help` isn't retried. The response has `pushed: 0`, and the caller decides what to do.
