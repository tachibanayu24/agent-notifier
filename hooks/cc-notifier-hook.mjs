#!/usr/bin/env node
// Claude Code と Codex のフックから呼ばれ、セッションに起きたことを cc-notifier のバックエンドへ送る。
//   cc-notifier-hook.mjs <エージェント>    claude（省いたときも）、codex。一覧は agents/index.mjs
//
// 設定は ~/.config/cc-notifier/env（CC_NOTIFIER_BACKEND_URL、CC_NOTIFIER_SHARED_SECRET、
// 任意で CC_NOTIFIER_MACHINE）。無いマシンでは何もしない。
// フックが失敗するとセッションの邪魔になるので、何が起きても黙って成功で終わる。

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { AGENTS, aliveSessionIds } from './agents/index.mjs'
import { buildEvent, loadConfig, workspaceTitle } from './lib.mjs'

const home = process.env.HOME || homedir()
const CONFIG = process.env.CC_NOTIFIER_ENV || join(home, '.config/cc-notifier/env')
// 確認待ちのセッションの目印。中身は、許可を待っているツールの名前。
// ツールが動くたびにバックエンドへ送らずに済ませるために手元に置く
const WAITING = join(home, '.cache/cc-notifier/waiting')

function readMarker(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

async function main() {
  const agent = AGENTS[process.argv[2] ?? 'claude']
  if (!agent) return
  const input = await readStdin()
  if (typeof input?.session_id !== 'string' || !/^[\w-]+$/.test(input.session_id)) return
  const marker = join(WAITING, input.session_id)
  const event = agent.eventFor(input, readMarker(marker))
  if (!event) return

  const config = loadConfig(CONFIG)
  if (!config?.CC_NOTIFIER_BACKEND_URL || !config.CC_NOTIFIER_SHARED_SECRET) return

  const session = agent.open(input, event, home)
  if (session === false) return

  if (event === 'wait') {
    mkdirSync(WAITING, { recursive: true })
    writeFileSync(marker, agent.waitingTool(input))
  } else if (event !== 'resume') {
    rmSync(marker, { force: true })
  }

  const body = buildEvent(event, input, {
    agent,
    env: process.env,
    config,
    name: session.name,
    // セッションの終わりは、終了の処理に間に合うように、cmux に聞かずにすぐ送る
    workspace: event === 'end' ? null : workspaceTitle(process.env),
    alive: aliveSessionIds(home),
    message: agent.waitMessage(input),
    seconds: event === 'stop' ? agent.turnSeconds(input, Date.now()) : null,
  })
  const res = await fetch(`${config.CC_NOTIFIER_BACKEND_URL.replace(/\/+$/, '')}/v1/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.CC_NOTIFIER_SHARED_SECRET}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  })
  // 再開は、届いてから目印を消す。届かなければ、次のツールの実行でもう一度送る
  if (event === 'resume' && res.ok) rmSync(marker, { force: true })
}

main().catch(() => {}).finally(() => process.exit(0))
