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

Migration 0017 copies the sessions, pending messages, records of ended sessions and receipts for events without timestamps. Old receipts and end records have no source, so they stay under the unknown machine and agent until they expire. The old Worker uses a single-column conflict target that no longer exists after 0017. Keep the interval between migration and deployment short.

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
| POST | `/v1/note` | The agent tells you something that needs nothing from you. Same body as `/v1/help` |
| GET | `/v1/sessions` | The app and the widget read the list of sessions |
| POST | `/v1/usage` | The collecting machine sends the usage of each account |
| GET | `/v1/usage` | The app, the widget and other machines read the usage |
| POST | `/v1/heartbeat` | A watched machine sends a heartbeat: `{machine}` |
| DELETE | `/v1/heartbeat/<machine>` | Stops watching a machine |

A supplied `machine` must be a nonempty name of at most 80 characters. Only `/v1/events` accepts a missing machine name for older hooks.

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

`event` is one of `start`, `prompt`, `wait`, `resume`, `stop`, `fail`, `end`. `id`, `machine`, `agent`, `at`, and everything from `workspace` on are optional.

The key is `(machine, agent, session_id)` for state, ordering, retries and notifications. A missing machine or agent matches only the same missing component. D1 uses empty strings for unknown components so the primary key stays unique. The list returns an unknown machine as `""` and an unknown agent as `null`. The same `session_id` can appear in several rows.

- `id` identifies the event (up to 64 letters, digits, `_` and `-`; anything else is treated as no `id`). A retry uses the same value. An event with the same ID as the last one applied, or as another one applied at that same `at`, is dropped, and `applied` in the response is false. Without an `id`, an event with the same `event` and `at` is taken as a retry.
- `at` is when the event happened on the hook's side, in milliseconds. Events of a session are applied in this order, not the order they arrive, and older ones are dropped (`applied` is false). Without it, the time of arrival is used and the backend keeps the event ID for a day to recognize retries. The backend rejects events with `at` or `alive_at` more than one minute ahead of its clock. The time of an event that arrives for a session with no row (ended, removed from the list, or not created yet) is kept in `absent_sessions` for a day, and no row is created from an earlier event.
- `alive` lists, per agent, the IDs of the sessions alive on the machine. For each agent present, rows that aren't in the list and have only received events earlier than `at` are removed. An invalid session ID discards that agent's entire list. Leave out an agent whose list isn't known.
- `session_id` holds letters, digits, `_` and `-` only (rejected otherwise), so that it can't collide with the keys of other notifications (`machine:…`, `usage:…`).
- `url` must be an HTTPS URL with a host and only printable, non-space ASCII characters.
- The list includes sessions last updated exactly seven days ago. The list and the five-minute sweep remove older rows. The sweep skips expired messages.
- `machine_color` is the color that stands for the machine, as `#rrggbb` (optional; anything else is ignored). The app and the widget paint the machine's label with it.
- Length limits: `machine` 80 and `session_id` 200 (rejected beyond that), `workspace` and `name` 120, `cwd` 1000, `url` 500 characters.

`agent` is the name of the agent running the session (`claude`, `codex`, `agy`). The backend keeps no list of agents: anything up to 32 characters of lowercase letters, digits and hyphens is stored and returned as it is.

### `GET /v1/sessions`

Waiting sessions come first, then running (`working`), then idle. `notice` tells whether the last event posted a notification that stays until you deal with it (`[WAIT]`, `[FAIL]`).

```json
{
  "now": 1797140000000,
  "sessions": [
    {"session_id": "…", "machine": "MacBook", "agent": "claude", "workspace": "…", "name": "…", "cwd": "…",
     "state": "working", "since": 1797139000000, "url": "https://claude.ai/code/session_…", "notice": false}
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

Each POST replaces the set of accounts. When both snapshots of an account include `updated_at`, the backend keeps the newer observation. Pick one machine to send it.

## FCM messages

Only data messages are sent. For a session, both `notify` (including in-session `[HELP]`) and `sync` carry the original `session_id`, the `machine` (empty if unknown) and the `agent` when known. Older apps can still read the messages but group by ID alone. Update the app to separate sessions that share an ID.

| `type` | Contents | Priority |
|---|---|---|
| `notify` | `kind`, `title`, `body`, `url`, `session_id`; `agent` for a session's notification and for `[HELP]`; `at` except for `[NOTE]`, `event_id` for session notifications, `[HELP]` and usage alerts, and `seq` to order events in the same millisecond | high |
| `sync` | `session_id`, `state` (`working`, `waiting`, `idle`, `ended`, `unchanged`); `at` and `event_id` unless `state` is `unchanged` | normal |

`at` is when the event behind the message happened, and `event_id` is its ID. FCM doesn't guarantee order, and a message can be delivered twice, so the app uses them to ignore what is older than, or the same as, what it has applied. The app tracks the order of `[HELP]` separately from session events. A session that left the list gets its own `sync` with `state` `ended` when its notification may still be on the phone. A `sync` whose `state` is `unchanged` only makes the widgets reload the list.

A `sync` that only makes the widgets reload the list gets a `collapse_key` and a TTL of 15 minutes, so that only the last one arrives after the phone was unreachable. One that removes a notification on the phone gets neither.

### Kinds and keys

The `kind` of a `notify` is `done` (finished), `wait` (needs you, or the agent tells you something) or `help` (the agent called). The app makes each stand out differently. A notification replaces the previous one of the same `kind` for the same session, and a `done` removes that session's `wait`. Outside a session, the app uses the synthetic `session_id` below. `help` is never removed this way, and neither is `[NOTE]`, whose `session_id` is never a session's ID.

| Notification | `kind` | `session_id` |
|---|---|---|
| `✋ [WAIT]`, `⚠️ [FAIL]`, `[DONE]` | `wait`, `wait`, `done` | The session's ID |
| `🆘 [HELP]` | `help` | The session's ID, or `help:<machine>:<directory>` when called from outside a session (a directory longer than 200 characters is cut and gets a hash) |
| `📣 [NOTE]` | `wait` | `note:<random ID>`, different for each one, so that a note replaces nothing |
| `[DOWN]`, `[UP]` | `wait`, `done` | `machine:<machine>` |
| `[90%]`, `[100%]` | `wait` | `usage:<account>:<label>`, with `:<scope>` when the window has one |

If a component contains `:`, the key uses `help::` or `usage::` followed by a JSON array of the components. For example, `usage::["x:5h","7d"]` and `usage:x:5h:7d` identify different windows. The same distinction applies to the record of usage alerts in D1.

When a usage report or a scheduled retry reads an older alert key, the backend uses the accounts saved alongside it to identify the window. It moves the threshold and any pending retry to the new key only if the match is unique and the new key has no record.

### Retries

When FCM answers 429 or 5xx, or can't be reached, the message is sent again to the devices it didn't reach.

- A session's notifications, and the `sync` messages that remove them, are written to D1 (`sessions.unsent`, or `absent_sessions.unsent` for a session that left the list) in the same transaction as the event, and cleared once sent. If the Worker is cut off, or D1 or FCM fails, the sweep every five minutes sends what is left. A message can therefore arrive twice, with the same `event_id`.
- After a failure they are retried once, after the response has been returned, 10 seconds later (or after `Retry-After`, up to 15 seconds). If a longer wait is needed, as with a 429 without `Retry-After`, the retry is left to the sweep, after the time asked for.
- When the next event for that session is applied, its message replaces the one that was left. If that event has no notification, a `sync` that removes the earlier one takes its place.
- A `sync` that only reloads the widgets is retried once and not kept.
- `[UP]` that reached no device is kept in `heartbeats.unsent` and sent again with the next heartbeat. `[DOWN]` is sent again on the next sweep.
- `/v1/help` and `/v1/note` aren't retried. The response has `pushed: 0`, and the caller decides what to do.
