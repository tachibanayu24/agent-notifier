# hooks

エージェント（Claude Code、Codex、Antigravity）から使うスクリプトが 2 つある。Node.js だけで動き、依存は無い。

- `agent-notifier-hook.mjs`: フックから呼ぶ。セッションに起きたことを、バックエンドの `POST /v1/events` へ送る
- `agent-notify.mjs`: LLM が本人を呼ぶときに自分で実行する。`POST /v1/help` へ送る

## 入れ方

1. 設定を `~/.config/agent-notifier/env` に書く（権限は 600）

    ```
    AGENT_NOTIFIER_BACKEND_URL=https://agent-notifier.<サブドメイン>.workers.dev
    AGENT_NOTIFIER_SHARED_SECRET=<バックエンドと同じ値>
    # 任意。通知とウィジェットに出すマシン名。無ければホスト名
    AGENT_NOTIFIER_MACHINE=MacBook
    ```

2. `~/.claude/settings.json` の `hooks` に、次の 11 個を足す（パスは置いた場所に合わせる）

    ```json
    {
      "hooks": {
        "SessionStart":     [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "timeout": 10 }] }],
        "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "timeout": 10 }] }],
        "PermissionRequest": [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "timeout": 10 }] }],
        "Notification":     [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "timeout": 10 }] }],
        "PostToolUse":      [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "timeout": 10 }] }],
        "PostToolUseFailure": [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "timeout": 10 }] }],
        "PostToolBatch":    [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "timeout": 10 }] }],
        "Stop":             [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "timeout": 10 }] }],
        "StopFailure":      [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "timeout": 10 }] }],
        "Interrupt":        [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "timeout": 10 }] }],
        "SessionEnd":       [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "timeout": 10 }] }]
      }
    }
    ```

3. Codex も使うなら、`~/.codex/hooks.json` の `hooks` に、`SessionStart`、`UserPromptSubmit`、`PermissionRequest`、`PreToolUse`、`PostToolUse`、`Stop`、`Interrupt`、`SessionEnd` の 8 つを足す。形は上と同じで、コマンドの最後にエージェントの名前（`codex`）を付ける。名前を省くと Claude Code として扱う。`PreToolUse` は本人への質問を拾うためのもので、`"matcher": "^request_user_input(_async)?$"` を付けて、ほかのツールでは呼ばれないようにする

    ```json
    "Stop": [{ "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs codex", "timeout": 10 }] }]
    ```

    Codex は、`Interrupt` と `SessionEnd` のフックを長くても 3 秒で打ち切る（`timeout` を長くしても変わらない）。この 2 つでは、フックは cmux に聞かずに、2 秒の期限で送る

    Codex は、信頼していないフックを動かさない。Codex の中で `/hooks` を開いて信頼する（cmux の中で起動した Codex では要らない）

    Codex の `/review` は、終わっても `Stop` のフックを呼ばない。`/review` の完了も通知するには、`~/.codex/config.toml` に `notify` を足す。最初のテーブル（`[...]`）より前に書く。`~` は展開されないので、絶対パスで書く

    ```toml
    notify = ["node", "/path/to/agent-notifier/hooks/agent-notifier-hook.mjs", "codex"]
    ```

    `notify` に書けるコマンドは 1 つだけ。ChatGPT アプリの Computer Use が書いた `notify`（`SkyComputerUseClient` と `turn-ended`）があるときは、置き換えずに、`--previous-notify` と、コマンドを JSON の配列にした文字列を後ろに足す。Codex は両方を呼ぶ

    ```toml
    notify = ["/…/SkyComputerUseClient", "turn-ended", "--previous-notify", '["node","/path/to/agent-notifier/hooks/agent-notifier-hook.mjs","codex"]']
    ```

4. Antigravity も使うなら、`~/.gemini/config/hooks.json` に、名前を付けたフックの定義を足す。コマンドの最後にエージェントの名前（`agy`）を付ける。Antigravity の形式では、`SessionStart`、`PreInvocation`、`Stop` はコマンドを直接並べ、`PreToolUse` と `PostToolUse` は `matcher` で質問のツールだけに絞る

    ```json
    {
      "agent-notifier": {
        "SessionStart":  [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs agy", "timeout": 10 }],
        "PreInvocation": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs agy", "timeout": 10 }],
        "PreToolUse":    [{ "matcher": "ask_question", "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs agy", "timeout": 10 }] }],
        "PostToolUse":   [{ "matcher": "ask_question", "hooks": [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs agy", "timeout": 10 }] }],
        "Stop":          [{ "type": "command", "command": "node ~/path/to/agent-notifier/hooks/agent-notifier-hook.mjs agy", "timeout": 10 }]
      }
    }
    ```

    読み込まれたフックは、Antigravity の中で `/hooks` を開くと見られる

5. 本人を呼ぶコマンドを、`PATH` の通った場所にリンクする

    ```sh
    ln -s ~/path/to/agent-notifier/hooks/agent-notify.mjs ~/.local/bin/agent-notify
    ```

設定のファイルが無いマシンでは、何も送らない。フックは、何が起きても終了コード 0 で終わり、何も出力しない（Antigravity には、何も変えないという返事の `{}` を返す）。

## 動き

- どのフックで何を送るかは、リポジトリの [README.md](../README.md) の表のとおり
- PostToolUse はツールの実行のたびに呼ばれる。確認待ちの目印（`~/.cache/agent-notifier/waiting/<セッション ID>/`）が無ければ、設定も読まず、何も送らずに終わる
- 確認待ちの目印は、設定やプロセスを調べる前に書く（並んで動く、ほかの待ちの答えのフックが、この待ちを見落とさないように）。送らないセッションだと分かったら取り消す
- Codex の PermissionRequest は、許可を自動レビュアーに回す前に呼ばれ、入力にレビュアーの種類が無い。会話記録にある手番の設定（`turn_context`）とセッションの設定（`thread_settings_applied`）が、どちらも自動レビュアーのときだけ、確認待ちを送らない。手番の途中でレビュアーを切り替えたときや、会話記録を読めないときは送る。`~/.codex/config.toml` は見ない（`approvals_reviewer` を書いていなくても、0.180.0 では自動レビュアーになることがある）
- 目印は、待ち 1 件を 1 ファイルにして、待っているサブエージェント、ツールの名前、ツールの入力のハッシュ（コマンドはトークンなどを含みうるので、そのままは書かない）を書く（並んで動くフックが、互いの待ちを上書きしないため）。同じところ（本体か、同じサブエージェント）で同じツールが同じ入力で動いたら、その待ちを 1 件外す。待ちが 1 件も無くなったときだけ、再開として送る。まだ待ちが残っていて、答えが出たのが最後に届いた待ち（通知に出ている本文）なら、残っている待ちの本文で確認待ちを送り直す。再開が届かなかったら目印を戻し、次のツールの実行でもう一度送る
- Claude Code の Notification には、誰のどのツールの許可かが入っていない（2.1.358 の文面は、いつも `Claude needs your permission`）。許可を求めた時点で呼ばれる PermissionRequest で目印だけを書き、約 6 秒後の Notification で、その目印を知らせたものに書き直して送る。通知の前に答えた許可では、何も送らない
    - どの目印の通知かは、5 秒以上前に書いた、まだ知らせていない目印のうち、いちばん新しいものとみなす（承認されて動いている途中のツールの目印も残っているため）
    - PermissionRequest には `tool_use_id` が無いので、ツールの入力で対応を取る
- Claude Code で許可を断って手番が続くと、断ったツールの PostToolUse は届かない。同じところが一緒に頼んだツールがすべて片付くと届く PostToolBatch で、そこの待ちをすべて外す
- MCP の入力待ち（`elicitation_dialog`、`elicitation_url_dialog`）は、Notification の `elicitation_response` で外す。承諾でも取り消しでも届く
- Claude Code は、バックグラウンドのサブエージェントが終わると、`<task-notification>` で始まる UserPromptSubmit で本体の手番を始める。ほかのサブエージェントが待っていれば、確認待ちのままにする
- Codex の PermissionRequest にも `tool_use_id` が無い。コマンドの許可では、コマンドの中身で対応を取る。ほかのツールは、許可を求めたときと動いたあとで入力が同じとは限らないので（apply_patch は末尾の改行が違う）、名前だけで見る。質問のツールは、`tool_use_id` で対応を取る
- Codex で許可を断ったことは、次の PreToolUse からは分からない（同じところが、許可を待ちながら並行してほかのツールを動かす）
- Codex のサブエージェントは、本体の手番が終わっても動き続ける。サブエージェントが待っていれば、本体の Stop では待ちを残す。断られて打ち切られたサブエージェントではフックが呼ばれないので、会話記録に手番の終わり（`turn_aborted`、`task_complete`）があれば残さない。サブエージェントが終わっても本体の手番は始まらないので、答えが出たら、再開ではなく、待機に戻す（本体の手番が止まっているセッションは `~/.cache/agent-notifier/codex-idle/` に書き残す）
- バックエンドに届かなかった出来事（つながらない、5xx）は、もう 1 回だけ送る。それでも届かなければ、あきらめる
- 送り先は `https://` だけ（共有シークレットを平文で流さないため）。このマシン自身（`http://localhost`、`http://127.0.0.1`）は例外
- Codex の質問のツールには、答えを待つもの（`request_user_input`）と、質問を出してすぐ終わるもの（`request_user_input_async`）がある。後者は、ツールが終わっても手番が終わっても答えが出ていないので、本人の次の入力まで確認待ちのままにする。その手番の終わりは送らない。ただし、質問から 30 秒より後に終わった手番（答えを待たずに作業を続けた）は、最後の発言を本文にして、確認待ちを送り直す
- Codex の `notify` は、`/review` だけでなく、ふつうの手番や、Codex がセッションの題を付ける手番が終わったときにも呼ばれる。`/review` の入力（UserPromptSubmit）のときに、手番を `~/.cache/agent-notifier/codex-reviews/<手番の ID>.json` に書き残し、`notify` の `turn-id` のファイルがあるときだけ、ファイルを消して、手番の終わりとして送る（`thread-id` は、レビュー用の子スレッドのもの）。ふつうの手番の終わりは、Stop だけで送る
- 引数なしで起動した `codex` は、常駐の `codex app-server` の下でフックを呼ぶ。環境変数が別の端末のものなので、ワークスペースの名前は付けず（題はディレクトリ名になる）、プロセスからセッションの生死を決めない
- サブエージェントのフック（`agent_id` が付く）は、確認待ちとその答えだけを送る。サブエージェントが指示を受けた、終わった、失敗した、は、セッションの手番の始まりや終わりではない
- 出来事には、フックが呼ばれた時刻を付ける。バックエンドは、この時刻の順に反映する
- セッションの名前は `~/.claude/sessions/*.json` から、ワークスペースの名前は `cmux workspace list --json` から取る
- Codex は動いているセッションの一覧を残さないので、フックが `~/.cache/agent-notifier/sessions/codex/` に書く。どのエージェントの出来事にも、エージェントごとの生きているセッションを付けて送る。Codex のプロセスを見つけられなかったセッションは、終わりの出来事が届くまで（出来事が 7 日届かなければそこまで）、生きているものとして送る
- ChatGPT アプリにつないであるマシンの Codex の通知には、アプリでセッションを開く URL（`https://chatgpt.com/codex/remote/thread/<セッションの ID>?hostId=<マシンの ID>`）を付ける
    - 文書には無い形で、Android の ChatGPT アプリの中にある URL の定義から見つけた。`hostId` が無いと、アプリの Codex の一覧までしか開かない
    - マシンの ID は、Codex の状態のデータベース（`~/.codex/state_<数字>.sqlite` の `remote_control_enrollments.environment_id`）から `sqlite3` コマンドで読む。読めないマシンでは URL を付けない
    - ChatGPT アプリからマシンがオフラインに見えているあいだは、セッションの画面までは開くが、中身は読み込まれない
- Codex が自分で使うセッション（入力の候補を作る、など）は、会話記録を残さない。フックの入力に会話記録のパスが無いセッションは、送らない
- `codex exec` は、会話記録の 1 行目にある起動のしかた（`source`、`originator`）で見分けて、送らない。会話記録を読めないセッションは、人が向き合っているものとして送る
- Antigravity（`agy`）は、入力を受け取った合図のフックが無いので、手番の最初のモデル呼び出しの前（`PreInvocation` の `invocationNum` が 0）を手番の始まりにする。手番の最後の発言と長さは、会話記録（`transcript.jsonl`）から読む。サブエージェントの会話（`rootConversationId` が違う）は、親の会話のセッションの中の出来事として扱う
- Antigravity には、セッションの終わりのフックが無い。フックが `~/.cache/agent-notifier/sessions/agy/` にプロセスを書き残し、プロセスが終わったセッションは、同じマシンの次の出来事で消える
- Antigravity の手番が、エラーか、モデルの呼び出しやトークンの上限で打ち切られたとき（`terminationReason` が `ERROR`、`MAX_INVOCATIONS`、`MAX_FORCED_INVOCATIONS`、`MAX_TOKEN_BUDGET_EXCEEDED`）は、完了ではなく失敗として送る
- `agy -p`（`--print`、`--prompt`）は、プロセスの引数で見分けて、送らない。Antigravity の共有サーバー（`agy server start`。既定は使わない）は、起動したときに過去の会話の開始を知らせるので、共有サーバーからの開始は送らない。共有サーバーにつないだセッション（`agy --server`）は、サーバーが動いているあいだ一覧に残る
- `claude -p` と Agent SDK は、セッションのファイルの `entrypoint`（`sdk-cli` など）で見分けて、送らない（`kind` は、`claude -p` でも `interactive` になる）。Remote Control につながっているセッションは、`entrypoint` が何であっても送る
- Claude Code のセッションの一覧は `~/.claude/sessions/` から読む。`CLAUDE_CONFIG_DIR` で別のディレクトリを使ったことがあれば、それも読む（使ったディレクトリは `~/.cache/agent-notifier/claude-config-dirs/` に書き残す）
- Codex のセッションには名前と開く URL を付けない。通知をタップするとアプリが開く
- Claude Code の通知をタップしたときに開く URL は、環境変数 `CLAUDE_CODE_BRIDGE_SESSION_ID`（Remote Control につながっているときだけ入る）から作る

## 本人を呼ぶ

```sh
agent-notify help "本番の DB に書く許可が要ります"
```

- マシン名、呼んだエージェント、いまのディレクトリ、cmux のワークスペースの名前、セッションの ID（`CLAUDE_CODE_SESSION_ID`、`CODEX_SESSION_ID`）、開く URL を付けて送る
- エージェントが別のエージェントを起動していると、環境変数は両方のものが残る。そのときは、親のプロセスをたどって、近いほうのエージェントのセッションとして送る
- 送れたら「通知を送りました（1 台）」と出す（FCM が受け付けた台数で、端末に出たことまでは確かめない）。送れなかったら、理由を標準エラーに出して終了コード 1 で終わる（フックと違い、届かなかったことを呼んだ側が知る必要がある）
- 人が向き合っていないセッション（`claude -p`）からも送れる

## 構成

| ファイル | 中身 |
|---|---|
| `agent-notifier-hook.mjs`、`agent-notify.mjs` | 入口 |
| `lib.mjs` | どのエージェントにも共通の部品（設定、送る内容、動いているセッションの一覧、プロセス） |
| `agents/index.mjs` | 対応しているエージェントの一覧と、エージェントの定義の項目 |
| `agents/claude.mjs`、`agents/codex.mjs`、`agents/agy.mjs` | エージェントごとの定義 |

## 確かめる

```sh
node --test "test/*.test.mjs"
```
