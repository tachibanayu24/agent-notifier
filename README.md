# agent-notifier

Claude Code、Codex、Antigravity のセッションが終わったとき、許可や質問で止まったとき、LLM が本人を呼んだときに、Android へ通知する。Claude Code の通知をタップすると Claude アプリで、Codex の通知をタップすると ChatGPT アプリで、そのセッションが開く。アプリの画面とホーム画面のウィジェットには、動いているセッションの状態と、契約ごとの利用枠を出す。常時動かすマシンが止まったときと、利用枠が残り少なくなったときにも通知する。

操作（承認、入力、セッションの終了）はしない。それは本体のリモート操作の機能に任せる。

## 構成

```mermaid
flowchart LR
  subgraph PC["PC"]
    CC["Claude Code、Codex、Antigravity"] -. "フック" .-> HK["hooks/agent-notifier-hook.mjs"]
  end
  subgraph CF["Cloudflare Workers"]
    API["backend（Hono）"] <--> D1[("D1<br/>devices / sessions / absent_sessions / usage / heartbeats")]
  end
  subgraph PHONE["Android"]
    SVC["FCM の受信"] --> NOTI["通知"]
    SVC --> WG["ウィジェット"]
  end
  HK -- "POST /v1/events" --> API
  API -- "FCM（data メッセージ）" --> SVC
  WG -- "GET /v1/sessions、/v1/usage" --> API
  NOTI -- "タップ" --> APP["Claude アプリ<br/>claude.ai/code/session_…"]
```

| ディレクトリ | 中身 |
|---|---|
| `hooks/` | エージェント（Claude Code、Codex、Antigravity）のフックから呼ぶスクリプト（セッションに起きたことをバックエンドへ送る）と、LLM が本人を呼ぶコマンド |
| `backend/` | Cloudflare Workers。セッションの状態を D1 に持ち、FCM で端末へ送る |
| `android/` | 通知を出し、ウィジェットを描くアプリ |

## 何が、いつ届くか

フックは、セッションに起きたことを 7 種類の出来事にして送る。

| 出来事 | Claude Code のフック | Codex のフック | Antigravity のフック | セッションの状態 | 通知 |
|---|---|---|---|---|---|
| `start` | SessionStart（圧縮のあとの再開を除く） | 同じ | SessionStart | 待機 | なし |
| `prompt` | UserPromptSubmit | 同じ | PreInvocation（手番の最初のモデル呼び出しの前） | 実行中 | なし |
| `wait` | Notification（`permission_prompt`、`elicitation_dialog`、`elicitation_url_dialog`） | PermissionRequest、PreToolUse（質問のツール `request_user_input`） | PreToolUse（質問のツール `ask_question`） | 確認待ち | `✋ [WAIT] ワークスペース名` |
| `resume` | PostToolUse、PostToolUseFailure（確認待ちのあとの 1 回だけ） | PostToolUse（同じ） | PostToolUse（同じ） | 実行中 | なし |
| `stop` | Stop、Interrupt（本人が止めたときは通知しない） | 同じ | Stop | 待機 | `[DONE] ワークスペース名`（下の条件を満たす手番だけ） |
| `fail` | StopFailure（API のエラーで手番が終わった） | なし | Stop（`terminationReason` が `ERROR` か、上限に達した打ち切り） | 待機 | `⚠️ [FAIL] ワークスペース名` |
| `end` | SessionEnd | 同じ | なし（プロセスが終わると行が消える） | 行を消す | なし |

- `[DONE]` を出すのは、60 秒以上かかった手番だけ。長さの数え方はエージェントで違う
    - Claude Code は、本人の最後の入力から数える（手番の途中に足した入力からも数え直す）
    - Codex は、手番の始まりから数える
    - Antigravity は、本人の最後の入力から数える
    - 長さが分からない手番（会話記録を読めない）は通知する
- 通知の本文は、最後の発言の先頭 300 文字。確認待ちでは、Claude Code の通知文か、Codex が許可を求めている理由（無ければツールの名前）か、質問の文。実行しようとしているコマンドは、トークンなどを含みうるので載せない
- ワークスペース名は cmux のワークスペースの題。cmux の外ではディレクトリ名
- 通知を出さない出来事でも、状態が変わったら、ウィジェットを更新させるための data メッセージを送る
- マシンが 2 台以上あるときだけ、通知の題とウィジェットにマシン名を出す
- 出来事は、届いた順ではなく、フックの側で起きた順に反映する。遅れて届いた古い出来事は捨てる
- 終了の出来事を送れずに落ちたセッションは、同じマシンの次の出来事に付いてくる「生きているセッションの一覧」で消える。一覧はエージェントごとに送り、一覧を読めなかったエージェントの行は消さない
- `claude -p`、Agent SDK、`codex exec`、`agy -p` のような、人が向き合っていないセッションは送らない。Claude Code のバックグラウンドのセッションは、本人の答えを待つので送る
    - Claude Code はセッションのファイルの起動のしかた（`sdk-cli` など）、Codex は会話記録の 1 行目、Antigravity はプロセスの引数で見分ける。読めないセッションは、人が向き合っているものとして送る
- 確認待ちの通知は、Claude Code では、数秒のあいだ答えが無いときに出る。Codex では、許可を求めた時点で出る
- 出来事には、どのエージェントのセッションかを付ける。アプリの一覧と通知には、エージェントのロゴが出る

エージェントごとに、できないことがある。

| | Claude Code | Codex | Antigravity |
|---|---|---|---|
| 通知をタップしてセッションを開く | Remote Control につながっているときだけ | ChatGPT アプリにつないであるマシンのセッションだけ（ほかは、アプリの Codex の画面が開く） | できない（アプリが開く） |
| セッションの名前 | 出る | 出ない | 出ない |
| 失敗で終わった手番の通知 | 出る | 出ない（フックが無い） | 出る |
| サブエージェントの確認待ち | 誰が待っているかがフックに届かないので、同じ名前のツールが終わると解除される（通知の文面からツールの名前を読めないときは、どのツールでも解除される） | サブエージェントごとに見分ける | サブエージェントごとに見分ける |
| 許可を断ったあと | 手番が終わるか、同じ名前のツールが動くまで、確認待ちのまま残る（断ったことがフックに届かない） | 同じ | 許可待ちは通知しない（下の行） |
| `/review` | 出る | 終わっても `[DONE]` が出ず、次の入力まで実行中のまま残る（Codex が Stop のフックを呼ばない） | 無い |
| 自動レビュアー（`approvals_reviewer = "auto_review"`） | 無い | 本人が答えなくてよい許可でも、確認待ちを通知する（フックが、レビュアーに回す前に呼ばれる） | 無い |
| コマンドの許可待ち | 通知する | 通知する | 通知しない（許可を求めたことがフックに届かない。確認待ちになるのは、質問のツールだけ） |
| 本人が止めた手番 | 待機に戻る | 待機に戻る | 次の入力まで実行中のまま残る（止めたことがフックに届かない） |

## 目立たせ方

通知は 3 種類あり、Android の通知チャンネルを分けて、目立たせ方を変える。音はどれも鳴らさない。

| 種類 | 通知 | チャンネル | 出し方 | バイブレーション |
|---|---|---|---|---|
| 済んだもの | `[DONE]`、`[UP]` | 完了 | 通知の一覧に入るだけ | 短く 1 回 |
| 対応が要るもの | `✋ [WAIT]`、`⚠️ [FAIL]`、`[DOWN]`、`[90%]` | 確認待ち | 画面の上に出る | 2 回 |
| LLM が呼んだもの | `🆘 [HELP]` | 呼び出し | 画面の上に出る | 長く 3 回 |

## 本人を呼ぶ

LLM が、自分では進められないときや、すぐ知らせるべきことが起きたときに、自分でコマンドを実行して本人を呼ぶ。

```sh
agent-notify help "本番の DB に書く許可が要ります"
```

- `🆘 [HELP] ワークスペース名` の題で、理由を本文にした通知が出る。Claude Code が Remote Control につながっていれば、タップすると、呼んだセッションが開く
- フックと違い、人が向き合っていないセッション（`claude -p`、`codex exec`）や、エージェントの外からも送れる
- 送れなかったとき（設定が無い、バックエンドに届かない、1 台にも送れない）は、終了コード 1 で終わる
- セッションの状態は変えない。手番が終わっても、通知は本人が見るまで残る
- いつ呼ぶかは、LLM への指示（`CLAUDE.md`、`AGENTS.md`）に書く。このリポジトリでは決めない

## エージェントを足す

ほかのエージェントに対応させるときに、変える場所は 2 つ。バックエンドは、エージェントの名前をそのまま通すので変えない。

1. `hooks/agents/<名前>.mjs` に、そのエージェントのフックの入力を出来事に直す定義を書き、`hooks/agents/index.mjs` に並べる（項目は `index.mjs` の先頭にある）。フックの名前が Claude Code と同じものは `lib.mjs` の `commonEventFor` に任せ、違うものだけを書く
2. `android/` の `data/Agent.kt` に 1 行と、ロゴの drawable を足す。足す前でも、一覧には端末のプロンプトの印が、通知にはエージェントの名前が出る

セッションの ID は、エージェントとマシンをまたいで重ならないものとして扱う（Claude Code、Codex、Antigravity は UUID）。連番のような重なりうる ID を使うエージェントでは、定義の `normalize` で、エージェントとマシンの名前を前に付けるなどして重ならないようにする。ID に使える文字は、英数字、`_`、`-` だけ（ほかの文字を含む ID の出来事は送らない）。

## 利用枠

利用枠のウィジェットは、契約（Claude Code、Codex など）ごとに、枠の使った割合、リセットまでの残り時間、いまの調子で使い続けたときの見込みを出す。

数字は、1 台のマシンで集めて `POST /v1/usage` へ送る。ほかのマシンは `GET /v1/usage` で同じ数字を読める。このリポジトリには集める仕組みを入れていない。本文の形は [backend/README.md](backend/README.md) にある。バックエンドは、内容が変わったときだけ書き込む。

使った割合が 90% と 100% に届いたときに、`[90%] 契約 枠` の題で通知する。同じ枠では、しきい値ごとに 1 回だけ通知する。1 台にも送れなかった通知は、次に数字が届いたときにもう一度送る。

数字が 30 分より古いときと、集めたマシンが事情（`notice`）を付けてきたときは、契約の名前の横に `⚠` を付けて出す。

## マシンの見張り

常時動かすマシンが止まったことに気づくための仕組み。見張りたいマシンから、5 分おきにハートビートを送る。

```sh
curl -fsS -X POST "$AGENT_NOTIFIER_BACKEND_URL/v1/heartbeat" \
  -H "Authorization: Bearer $AGENT_NOTIFIER_SHARED_SECRET" \
  -H "Content-Type: application/json" -d '{"machine":"mini"}'
```

- ハートビートが 15 分途絶えると `[DOWN] マシン名` を通知する。途絶えたままなら、1 日ごとにもう一度通知する。1 台にも送れなかったときは、次の見回り（5 分後）でもう一度送る
- ハートビートが戻ると `[UP] マシン名` を通知し、端末に残っている `[DOWN]` を消す
- 見張るのは、ハートビートを一度でも送ったマシンだけ。スリープするマシンからは送らない
- 見張りをやめるときは `DELETE /v1/heartbeat/<マシン名>` を呼ぶ
- 途絶えは Workers の Cron Trigger（5 分おき）で探すので、気づくまでに 15〜20 分かかる

## セットアップ

順に、[backend/README.md](backend/README.md)、[android/README.md](android/README.md)、[hooks/README.md](hooks/README.md) を見る。

共有シークレット（`SHARED_SECRET`）は、フック、バックエンド、アプリの 3 か所で同じ値を使う。これと、FCM のサービスアカウントの鍵、Workers の URL、`google-services.json` は、このリポジトリに入れない。
