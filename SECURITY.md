# Security

Please report vulnerabilities privately through [GitHub's security advisories](https://github.com/tachibanayu24/agent-notifier/security/advisories/new), not in public issues.

## What leaves your machines

For each event, the hook script sends these to your Worker, which keeps the latest of them per session in D1 and passes notifications to your phone through FCM (Google):

- The machine's name, the agent's name, the working directory, the workspace's title and the session's title
- Up to 1,000 characters of the agent's last message, of what it is asking, or of the text given to `agent-notify`. The Worker forwards the first 300 and doesn't store them unless delivery fails
- The session's ID, the IDs of the other sessions alive on the machine, the time of the event and the length of the turn
- The URL that opens the session in the Claude or ChatGPT app

The app sends its FCM token and the phone's name when it registers.

The command an agent is about to run and the arguments of an MCP tool waiting for permission are never sent, since they may contain a token. Of the destination of a network permission, only the host name is sent. On disk, the script records a wait as the tool's name, a hash of its input and the notification's text, not the input. The files it writes under `~/.cache/agent-notifier` are readable only by you (mode 600, in directories of mode 700).

Nothing is sent anywhere else. There's no telemetry, and the backend is the Worker you deployed.

## The shared secret

One secret authenticates the hooks, the app and anything else that calls the backend. Whoever has it can read the session list and usage, send events and notifications, and register a device, which then receives every notification.

- The hook script sends it only over `https://` (or to this machine itself). Keep the configuration file at mode 600.
- An APK built with the secret in `local.properties` contains it. Don't share that APK; build without the values and type them into the settings screen if the APK has to leave your hands.
- The app keeps it in DataStore, excluded from backups.
- To rotate it, set a new `SHARED_SECRET` on the Worker, then update the configuration file on each machine and the app's settings. Registered devices keep receiving notifications after a rotation, so if the secret leaked, also delete the rows of the `devices` table and register again from the app.

## Known limits

- A notification opens the `https://` URL its event carried, whatever the host. Someone with the shared secret can therefore send a notification that looks like an agent's and opens a page of their choice.
- Notification text is shown on the lock screen according to your phone's settings.
- Session rows stay in D1 until the session ends, is found dead, or has had no event for seven days; a notification that couldn't be delivered is kept with its text until it is delivered or superseded.
