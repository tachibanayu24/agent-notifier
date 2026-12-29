# Contributing

Issues and pull requests are welcome.

## Setup

Each part is built and tested on its own.

| Part | Needs | Test |
|---|---|---|
| `hooks/` | Node.js | `node --test "test/*.test.mjs"` |
| `backend/` | Node.js 22.19 or later, `npm install` | `npm test` and `npm run typecheck` |
| `android/` | A JDK (Android Studio's works) and the Android SDK | `./gradlew testDebugUnitTest` and `./gradlew lintDebug` |

None of the tests needs a Cloudflare account, a Firebase project or a phone: D1 is an in-memory SQLite and FCM is faked. Building and testing the app do need a `google-services.json` (a placeholder will do for the tests); see [android/README.md](android/README.md).

## Before opening a pull request

1. The tests of the part you changed pass. A change to what is notified, or when, comes with a test: the decision logic lives in functions without side effects so that it can be tested.
2. The hook script still can't fail the agent: it exits with 0 whatever happens, prints nothing the agent didn't ask for, and returns at once when there is nothing to send. It runs on every tool call.
3. A change to a D1 table comes with a migration, and works while the old hooks and the old app are still out there.
4. If notifications, the list or a widget look different, replace the images in `docs/`.
5. The documentation says what the code now does: [docs/events.md](docs/events.md) for what each agent's hooks become, the part's README for the rest.

6. Code comments and commit messages are in Japanese, like the surrounding code; documentation is in English.

## Scope

This project notifies and shows. Operating a session from the phone (approving, typing, ending) is left to the agents' own remote features, and won't be added.

## Secrets

The shared secret, the FCM service account key, your Worker's URL, `google-services.json` and `local.properties` are never committed, and their values don't belong in issues, logs or screenshots.
