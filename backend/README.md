# backend

Cloudflare Workers（Hono）と D1。フックから出来事を受け取り、セッションの状態を持ち、FCM で Android へ送る。5 分おきの Cron Trigger で、ハートビートが途絶えたマシンを探す。

## API

`/v1/*` は `Authorization: Bearer <SHARED_SECRET>` が要る。

| メソッド | パス | 役割 |
|---|---|---|
| GET | `/health` | 生きているかの確認（認証なし） |
| POST | `/v1/devices/register` | Android が FCM のトークンを登録する。`{device_id, fcm_token, name}` |
| POST | `/v1/events` | フックが出来事を送る |
| POST | `/v1/help` | LLM が本人を呼ぶ。`{machine, cwd, message}`、省けるものは `agent`、`workspace`、`session_id`、`url` |
| GET | `/v1/sessions` | ウィジェットがセッションの一覧を取る |
| POST | `/v1/usage` | 利用枠を集めるマシンが、契約ごとの利用枠を送る |
| GET | `/v1/usage` | ウィジェットと、ほかのマシンが利用枠を取る |
| POST | `/v1/heartbeat` | 見張るマシンが、ハートビートを送る。`{machine}` |
| DELETE | `/v1/heartbeat/<マシン名>` | マシンを見張りから外す |

`POST /v1/events` の本文。

```json
{
  "id": "出来事ごとの UUID",
  "machine": "MacBook",
  "agent": "claude",
  "session_id": "…",
  "event": "stop",
  "at": 1797140000000,
  "cwd": "/path/to/project",
  "workspace": "ワークスペース名",
  "name": "セッション名",
  "url": "https://claude.ai/code/session_…",
  "message": "最後の発言",
  "turn_seconds": 600,
  "alive": {"claude": ["そのマシンで生きている Claude Code のセッションの ID"], "codex": []}
}
```

`event` は `start`、`prompt`、`wait`、`resume`、`stop`、`fail`、`end`。`id`、`agent`、`at` と、`workspace` 以降は省ける。

- `id` は、出来事ごとの ID（64 文字まで）。送り直すときは同じ値にする。最後に反映した出来事と同じ ID の出来事は捨てる（`applied` が false になる）。省くと、`event` と `at` が同じものを送り直しとみなす
- `at` は、出来事がフックの側で起きた時刻（ミリ秒）。同じセッションの出来事は、届いた順ではなくこの順に反映し、古いものは捨てる（応答の `applied` が false になる）。省くと、届いた時刻を使う。行の無いセッション（終わった、一覧から消した、まだ行ができていない）に届いた出来事の時刻は `absent_sessions` に 1 日残し、それより前の出来事で行を作らない
- `alive` は、エージェントごとの、そのマシンで生きているセッションの ID。入っているエージェントの行のうち、一覧に無く、`at` より前の出来事しか届いていない行を消す。一覧が分からないエージェントは入れない
- `url` は `https://` で始まるものだけを受け取る
- 長さの上限は、`machine` が 80、`session_id` が 200（超えると受け取らない）、`workspace` と `name` が 120、`cwd` が 1000、`url` が 500 文字

`agent` は、セッションを動かしているエージェントの名前（`claude`、`codex`）。バックエンドは一覧を持たず、英小文字、数字、ハイフンの 32 文字までならそのまま保存して返す。

`GET /v1/sessions` の応答。確認待ち、実行中、待機の順に並ぶ。

```json
{
  "now": 1797140000000,
  "sessions": [
    {"session_id": "…", "machine": "MacBook", "agent": "claude", "workspace": "…", "name": "…", "cwd": "…",
     "state": "working", "since": 1797139000000, "url": "https://claude.ai/code/session_…"}
  ]
}
```

`POST /v1/usage` の本文。`GET /v1/usage` は、これに `now` と `updated_at` を足して返す。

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

`label` は枠の長さ（`5h`、`7d`）、`scope` は枠の対象（モデルの名前など。全体の枠なら null）、`used` は使った割合、`resets_at` は枠がリセットされる時刻（ミリ秒）。`notice` は数字をそのまま信じてはいけない事情、`updated_at` は数字を取った時刻（ミリ秒）。`plan`、`scope`、`resets_at`、`extras`、`notice`、`updated_at` は省ける。

利用枠は全体で 1 組だけ持ち、届いた内容で置き換える。送るマシンは 1 台に決める。

FCM で送るのは data メッセージだけ。

| `type` | 中身 | 優先度 |
|---|---|---|
| `notify` | `kind`、`title`、`body`、`url`、`session_id`、セッションの通知では `agent`、セッションと `[DOWN]`、`[UP]` の通知では `at` | high |
| `sync` | `session_id`、`state`（`working`、`waiting`、`idle`、`ended`、`unchanged`）、`at`、`ended` | normal |

`at` は、もとになった出来事が起きた時刻。FCM は届く順を保証しないので、端末は、これより後の出来事で出した確認待ちの通知を消さない。`ended` は、その出来事で一覧から消えたセッションの ID（カンマ区切り）で、端末はそれらの確認待ちの通知を消す。FCM の data は 4096 バイトまでなので、1 通に収まらない分と、通知と一緒に分かった分は、別の `sync` に分けて送る。`state` が `unchanged` の `sync` は、`ended` だけを伝える。

`sync` のうち、ウィジェットに一覧を取り直させるだけのものには、`collapse_key` と 15 分の TTL を付ける（端末がつながらないあいだに溜まっても、最後の 1 通だけが届く）。`ended` を運ぶものと、確認待ちか失敗のあとのものは、端末に出ている通知を消すので付けない。

FCM が 429 か 5xx を返したときと、つながらなかったときは、送れなかった端末へ送り直す。

- `/v1/events` の知らせは、応答を返したあとに 10 秒（`Retry-After` が 15 秒までならその長さ）空けて 1 回送り直す。429 で `Retry-After` が無いときのように、それより長く空ける必要があれば送り直さない
- それでも 1 台にも送れなかったセッションの通知は、`sessions.unsent` に残して、5 分おきの見回りで送り直す（`Retry-After` で指定された長さを空ける）。そのセッションに次の出来事が届いたら、用済みなので捨てる
- `[UP]` は、1 台にも送れなければ `heartbeats.unsent` に残して、次のハートビートで送り直す。`[DOWN]` は、次の見回りで送り直す
- `/v1/help` は送り直さず、`pushed` が 0 の応答を返す。呼んだ側が失敗を知って判断する

`notify` の `kind` は、済んだもの（`done`）、対応が要るもの（`wait`）、LLM が本人を呼んだもの（`help`）。端末は `kind` ごとに目立たせ方を変える。`session_id` は通知をまとめる単位で、同じ値、同じ `kind` の通知は上書きされ、`done` が届くと同じ値の `wait` が消える（`help` は消えない）。

| 通知 | `kind` | `session_id` |
|---|---|---|
| `✋ [WAIT]`、`⚠️ [FAIL]`、`[DONE]` | `wait`、`wait`、`done` | セッションの ID |
| `🆘 [HELP]` | `help` | セッションの ID。セッションの外から呼んだときは `help:<マシン名>:<ディレクトリ>` |
| `[DOWN]`、`[UP]` | `wait`、`done` | `machine:<マシン名>` |
| `[90%]`、`[100%]` | `wait` | `usage:<契約>:<枠>` |

## 動かす

```sh
npm install
npx wrangler d1 create agent-notifier     # 出力の database_id を wrangler.toml に書く
npm run migrate:remote
npx wrangler secret put SHARED_SECRET             # openssl rand -hex 32 で作る
npx wrangler secret put FCM_PROJECT_ID
npx wrangler secret put FCM_SERVICE_ACCOUNT_JSON  # サービスアカウントの JSON を 1 行で
npm run deploy
```

手元で動かすときは、`.dev.vars.example` を `.dev.vars` に写して値を入れ、`npm run migrate:local` と `npm run dev` を流す。

## 確かめる

```sh
npm test           # 判断の部分（src/events.ts、src/usage.ts、src/heartbeat.ts）、D1 に反映する部分（src/sessions.ts）、ルート（src/index.ts）のテスト。D1 はメモリ上の SQLite、FCM は偽の応答で動かす
npm run typecheck
```
