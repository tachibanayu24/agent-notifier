#!/usr/bin/env node
// LLM が、本人を呼ぶために自分から実行するコマンド。スマホに [HELP] の通知が出る。
//   cc-notify help <呼ぶ理由>
//
// 設定はフックと同じ ~/.config/cc-notifier/env。フックと違い、届かなかったことを呼んだ側が
// 知る必要があるので、失敗は標準エラーに出して終了コード 1 で終わる。
// 無人のセッション（`claude -p`、`codex exec`）や、エージェントの外からも送れる。

import { homedir } from 'node:os'
import { join } from 'node:path'
import { callingAgent } from './agents/index.mjs'
import { backendUrl, buildHelp, loadConfig, workspaceTitle } from './lib.mjs'

const USAGE = '使い方: cc-notify help <呼ぶ理由>'

function fail(message) {
  console.error(`cc-notify: ${message}`)
  process.exit(1)
}

async function main() {
  const [command, ...rest] = process.argv.slice(2)
  const message = rest.join(' ').trim()
  if (command !== 'help' || !message) fail(USAGE)

  const home = process.env.HOME || homedir()
  const config = loadConfig(process.env.CC_NOTIFIER_ENV || join(home, '.config/cc-notifier/env'))
  const url = backendUrl(config)
  if (!url || !config.CC_NOTIFIER_SHARED_SECRET) {
    fail('送り先の設定（~/.config/cc-notifier/env）が無いか、送り先が https ではありません。通知は送っていません')
  }

  const body = buildHelp(message, { agent: callingAgent(process.env), env: process.env, config, cwd: process.cwd(), workspace: workspaceTitle(process.env) })
  let res
  try {
    res = await fetch(`${url}/v1/help`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.CC_NOTIFIER_SHARED_SECRET}` },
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
