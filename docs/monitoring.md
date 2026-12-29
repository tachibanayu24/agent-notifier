# Usage limits and machine heartbeats

Both are optional. The backend stores and shows what it is sent; what sends it is yours to write (a cron job, a launchd agent). This repository has no collector.

## Usage limits

The usage widget shows, for each account (Claude Code, Codex and so on), how much of each window is used, how long until it resets, and, once 5% of the window has passed, where you'll end up if the current pace would take you over 100%.

One machine collects the numbers and sends them with `POST /v1/usage`. Other machines can read the same numbers with `GET /v1/usage`. The request body is described in [backend/README.md](../backend/README.md). The backend writes only when the content changed.

- When a window reaches 90% and 100%, a notification titled `[90%] account window` is sent (the account is `accounts[].name`, such as `claude`), once per threshold for the same window. One that couldn't be delivered to any device is sent again the next time numbers arrive.
- A `⚠` appears next to the account's name when the numbers are more than 30 minutes old, or when the collecting machine attached a `notice`.

## Machine heartbeats

This is for noticing that an always-on machine stopped. Send a heartbeat from the machine every five minutes:

```sh
curl -fsS -X POST "$AGENT_NOTIFIER_BACKEND_URL/v1/heartbeat" \
  -H "Authorization: Bearer $AGENT_NOTIFIER_SHARED_SECRET" \
  -H "Content-Type: application/json" -d '{"machine":"mini"}'
```

- After 15 minutes without a heartbeat, `[DOWN] machine` is sent, and again every day while it stays quiet. If it couldn't be delivered to any device, it is sent again on the next sweep, five minutes later.
- When heartbeats come back, `[UP] machine` is sent and the `[DOWN]` on the phone is removed. If it couldn't be delivered, it is sent again with the next heartbeat.
- Only machines that have sent at least one heartbeat are watched. Don't send them from a machine that sleeps.
- To stop watching a machine, call `DELETE /v1/heartbeat/<machine>`.
- Silence is found by a Workers cron trigger that runs every five minutes, so it takes 15 to 20 minutes to notice.
