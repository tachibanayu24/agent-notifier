#!/usr/bin/env node
// LLM が、本人を呼ぶか、本人に知らせるために、自分から実行するコマンド。
//   agent-notify help <呼ぶ理由>      本人の操作が要るとき。スマホに [HELP] の通知が出る
//   agent-notify note <知らせる内容>  本人の操作は要らないが、今知らせたいとき。スマホに [NOTE] の通知が出る
//
// 設定はフックと同じ ~/.config/agent-notifier/env。フックと違い、届かなかったことを呼んだ側が
// 知る必要があるので、失敗は標準エラーに出して終了コード 1 で終わる。
// 無人のセッション（`claude -p`、`codex exec`）や、エージェントの外からも送れる。

import { homedir } from 'node:os'
import { join } from 'node:path'
import { callingAgent } from './agents/index.mjs'
import { backendUrl, buildCall, loadConfig, workspaceTitle } from './lib.mjs'

/** 命令の名前が、そのままバックエンドのパス（`/v1/<命令>`）になる */
const COMMANDS = ['help', 'note']
const USAGE = '使い方: agent-notify help <呼ぶ理由> | agent-notify note <知らせる内容>'

function fail(message) {
  console.error(`agent-notify: ${message}`)
  process.exit(1)
}

async function main() {
  const [command, ...rest] = process.argv.slice(2)
  const message = rest.join(' ').trim()
  if (!COMMANDS.includes(command) || !message) fail(USAGE)

  const home = process.env.HOME || homedir()
  const config = loadConfig(process.env.AGENT_NOTIFIER_ENV || join(home, '.config/agent-notifier/env'))
  const url = backendUrl(config)
  if (!url || !config.AGENT_NOTIFIER_SHARED_SECRET) {
    fail('送り先の設定（~/.config/agent-notifier/env）が無いか、送り先が https ではありません。通知は送っていません')
  }

  const body = buildCall(message, { agent: callingAgent(process.env), env: process.env, config, cwd: process.cwd(), workspace: workspaceTitle(process.env) })
  if (!body) fail('マシン名は 80 文字以内で設定してください。通知は送っていません')
  let res
  try {
    res = await fetch(`${url}/v1/${command}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.AGENT_NOTIFIER_SHARED_SECRET}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    })
  } catch (e) {
    // 応答を待ち切れなかったときは、送られているかもしれない。送っていないと言い切ると、もう一度呼ばれて二重になる
    if (e.name === 'TimeoutError') fail('バックエンドから応答がありませんでした。通知が送られたかは分かりません')
    fail(`バックエンドに届きませんでした（${e.name}）。通知は送っていません`)
  }
  if (!res.ok) fail(`バックエンドが ${res.status} を返しました。通知は送っていません`)
  const { pushed } = await res.json()
  if (!pushed) fail('1 台にも送れませんでした（端末が登録されていないか、FCM への送信に失敗しました）')
  console.log(`通知を送りました（${pushed} 台）`)
}

main()
