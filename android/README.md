# android

The Android app. It notifies you when Claude Code, Codex and Antigravity sessions finish or wait, and shows the state of the sessions and the usage of each plan in the app and in home screen widgets. It doesn't operate the sessions (approve, answer, send prompts).

## Build

If there is no Java on the system, use the JDK that comes with Android Studio.

```sh
export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
cd android
./gradlew assembleDebug        # app/build/outputs/apk/debug/app-debug.apk
./gradlew testDebugUnitTest    # JVM unit tests (app/src/test)
./gradlew lintDebug
```

### Files you provide

Both are ignored by git.

- `app/google-services.json`: register an Android app with the package name `com.tachibanayu24.agentnotifier` in the Firebase console and download it.
- `local.properties`: where the Android SDK is, and the backend's settings.

```properties
sdk.dir=/Users/<you>/Library/Android/sdk
AGENT_NOTIFIER_BACKEND_URL=https://<your backend's host>
AGENT_NOTIFIER_SHARED_SECRET=<the same value as the backend's SHARED_SECRET>
```

The `AGENT_NOTIFIER_*` values go into `BuildConfig` at build time and are copied to DataStore on first launch. If you leave them empty, enter them in the app's settings screen instead.

Use an HTTPS base URL with a host and an optional path. Leave out credentials, query strings and fragments. Like the [hooks](../hooks/README.md), the app accepts HTTP only for `localhost`, `127.0.0.1` and `[::1]`. The same checks apply to settings, saved URLs and build defaults.

A build made with these values contains your shared secret. Don't hand the APK to anyone.

## Install

Connect a phone with USB debugging on and run one of these.

```sh
./gradlew installDebug
# or
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

On launch the app asks for permission to post notifications and registers the device with the backend. In the settings screen (the gear at the top right of the list), the three test buttons post a notification of each kind locally, so you can feel the difference in vibration.

Add the two widgets (sessions, usage) from the home screen's widget picker.

## Layout

```
AgentNotifierApp                 creates the notification channels (done, waiting, call)
MainActivity                     switches between the list and the settings; starts in the settings when unconfigured
ui/DashboardScreen               the list: session states and the usage of each plan (same rows and colors as the widgets)
ui/SettingsScreen                settings: the backend, registration status, notification permission, test notifications
ui/MainViewModel                 reloads GET /v1/sessions and /v1/usage every 30 seconds while on screen, and on pull
notification/
  AgentNotifierMessagingService  receives FCM
  RegistrationWorker             registers the device when the token changes (waits for a connection, retries on failure)
  FcmEvent                       reads data messages and decides which notifications to post and remove (no Android dependency)
  EventTimes                     the last event applied, per session: its time and the IDs seen at that time
  Notifier                       posts and removes notifications
  SessionList                    fetches the list and removes the waits that are over
widget/
  AgentNotifierWidget            the session widget (draws the saved state, nothing else)
  UsageWidget                    the usage widget (likewise)
  WidgetStyle                    the look both widgets share (colors, frame, header)
  AgentNotifierWidgetReceiver    starts periodic sync when the widget is added
  UsageWidgetReceiver            likewise
  WidgetSyncWorker               fetches /v1/sessions and /v1/usage for the widgets that are placed, and saves the state; also fetches the list while a wait notification is shown
  WidgetRows                     the text of a session row and its elapsed time (no Android dependency)
  UsageRows                      the text, columns and projection of a usage row (no Android dependency)
data/
  Agent                          the known agents: display name and logo
  Config                         the URL, shared secret and device ID in DataStore
  BackendClient                  the Ktor client (POST /v1/devices/register, GET /v1/sessions, GET /v1/usage)
  Sessions                       the type and parsing of the /v1/sessions response
  Usage                          the type and parsing of the /v1/usage response
```

## FCM data messages

| `type` | What the app does |
|---|---|
| `notify` | Posts a notification of its `kind` (`done`, `wait`, `help`) on that kind's channel. The same kind for the same session replaces the previous one, and `done` removes the same session's `wait` (never `help`). A tap opens `url`, or this app when it is empty |
| `sync` | Posts nothing. Unless `state` is `waiting` or `unchanged`, removes that session's `wait` |

Either one makes the widgets sync. Otherwise the widgets sync when added and every 15 minutes (WorkManager).

Notifications, event history and list rows use the machine name, agent and session ID together. A message without a `machine` field uses the old ID alone, even if it has an agent. On refresh, a legacy wait stays while any session with that ID still has a notice. A new message with an empty `machine` field belongs to the unknown machine.

FCM doesn't guarantee order and can deliver a message twice, so both look at the time (`at`) and the ID (`event_id`) of the event.

- `EventTimes` keeps the latest event for each of the 200 most recent keys. Session events, help requests, usage windows and machine alerts share this limit. While a key is in the history, the app ignores older events and duplicates for that key. After eviction, a duplicate can post a notification again.
- When removing a `wait`, one that was posted by an event later than the removing message stays.
- The `wait` of a session in `ended` (it left the list) is removed by any message.
- When the list is reloaded, a `wait` that was shown before the request is removed if its session is no longer in the list or has `notice` false, in case the message that removes it never arrived. With a backend that doesn't send `notice`, only the waits of running sessions are removed.
- When FCM drops messages it was holding (`onDeletedMessages`), the list is reloaded.

## Notification channels

The settings of each kind are in `NotifyKind` (`notification/FcmEvent.kt`). None of them makes a sound.

| Kind | Channel (ID) | Importance | Vibration |
|---|---|---|---|
| `done` | 完了 (`notify`) | Default | 60 ms, once |
| `wait` | 確認待ち (`wait`) | High (heads-up) | 180 ms, twice |
| `help` | 呼び出し (`help`) | High (heads-up) | 500 ms, three times |

Importance and vibration can't be changed from the app once a channel exists; the user changes them in the system settings. To change them in code, change the channel's ID.

Android bundles an app's notifications into one group. The app makes its own groups, one per kind and agent (`kind:<kind>:<agent>`, or `kind:<kind>` for notifications without an agent such as `[DOWN]`), each with a summary notification, so that a `help` or a `wait` isn't buried in a bundle of `done`. Each notification shows its agent's logo as the large icon. The summary of a group that has become empty is removed on the next message or when the app is opened.

## Usage display

The app and widget truncate the displayed percentage. The original value determines the color (yellow at 70%, red at 90%). Each filled gauge cell turns yellow when its right edge passes 70% and red past 90%.

Once 5% of a window has elapsed, divide the reported percentage by the fraction elapsed at `updated_at` (use the current time if missing). Round to the nearest integer with ties to even. Show yellow from 80%, red from 100% and `999+%` above 999%. After 30 minutes, hide the projection and show a warning. A collector notice takes precedence over the age in the warning.

Time left always uses the current time. Show at least `1m` until reset, then `reset` with zero usage. Elapsed time since a session entered its state or an account was updated reads `now` below 90 seconds, minutes below an hour, hours below 48 hours and days thereafter.
