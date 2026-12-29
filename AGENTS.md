# agent-notifier

Notifies an Android phone when Claude Code, Codex and Antigravity sessions finish, wait for the user, or call them, and shows the sessions' state in widgets. Read [README.md](README.md) for the whole picture.

## Rules

- This project notifies and shows, read-only. Don't add operations from the phone (approve, type, end). Those are the agents' own job.
- Don't commit the shared secret, the FCM service account key, the Worker's URL, `google-services.json` or `local.properties`. Don't print their values to the terminal or to logs.
    - Don't display files that hold them (`backend/.dev.vars`, `android/local.properties`, `android/app/google-services.json`, `~/.config/agent-notifier/env`) with `cat`, `sed`, `grep` and the like, even to mask the values line by line: the service account key spans several lines, and the lines after the first slip through. Read the key names with a script that parses the file and prints names only.
- The hook script never fails the agent: exit code 0, and nothing on standard output except the reply an agent's hooks require (Antigravity). It is called on every tool run, so end at once when there is nothing to send.
- Put decision logic (which event notifies what) in functions without side effects, and test them.
    - `backend/`: `npm test`, `npm run typecheck`
    - `hooks/`: `node --test "test/*.test.mjs"`
    - `android/`: `./gradlew testDebugUnitTest`
- After changing a D1 table, run both `npm run migrate:remote` and `npm run deploy`.
- Stop only processes you started, one at a time with `kill <PID>` after checking the PID and command with `ps`. Don't use `pkill`, `killall` or anything that pipes into `kill`.
- Documentation (`README.md`, `docs/`, each part's README) is in English, and says what the code does now. Details go in `docs/`, not in the top README.
- Code comments and commit messages are in Japanese.
