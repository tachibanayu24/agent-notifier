# Security

Please report vulnerabilities privately through [GitHub's security advisories](https://github.com/tachibanayu24/agent-notifier/security/advisories/new), not in public issues.

## What leaves your machines

For each event, the hook script sends these to your Worker, which keeps the latest of them per session in D1 and passes notifications to your phone through FCM (Google):

- The machine's name, the working directory, the workspace's title and the session's title
- The first 300 characters of the agent's last message, or what it is asking permission for
- The session's ID, and the URL that opens it in the Claude or ChatGPT app

The command an agent is about to run is never sent, since it may contain a token. On disk, the script records waits as the tool's name and a hash of its input, not the input.

Nothing is sent anywhere else. There's no telemetry, and the backend is the Worker you deployed.

## The shared secret

One secret authenticates the hooks, the app and anything else that calls the backend. Whoever has it can read the session list and usage, register a device, and send events and notifications.

- The hook script sends it only over `https://` (or to this machine itself). Keep the configuration file at mode 600.
- An APK built with the secret in `local.properties` contains it. Don't share that APK; build without the values and type them into the settings screen if the APK has to leave your hands.
- The app keeps it in DataStore, excluded from backups.
- To rotate it, set a new `SHARED_SECRET` on the Worker, then update the configuration file on each machine and the app's settings.

## Known limits

- A notification opens the `https://` URL its event carried, whatever the host. Someone with the shared secret can therefore send a notification that looks like an agent's and opens a page of their choice.
- Notification text is shown on the lock screen according to your phone's settings.
- Session rows stay in D1 until the session ends or is found dead; a notification that couldn't be delivered is kept with its text until it is delivered or superseded.
