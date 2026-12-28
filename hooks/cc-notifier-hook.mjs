#!/usr/bin/env node
// Claude Code と Codex のフックから呼ばれ、セッションに起きたことを cc-notifier のバックエンドへ送る。
//   cc-notifier-hook.mjs <エージェント>    claude（省いたときも）、codex。一覧は agents/index.mjs
//
// 設定は ~/.config/cc-notifier/env（CC_NOTIFIER_BACKEND_URL、CC_NOTIFIER_SHARED_SECRET、
// 任意で CC_NOTIFIER_MACHINE）。無いマシンでは何もしない。
// フックが失敗するとセッションの邪魔になるので、何が起きても黙って成功で終わる。

import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { AGENTS, aliveSessionIds } from './agents/index.mjs'
import { answeredIndex, buildEvent, loadConfig, readWaiting, workspaceTitle } from './lib.mjs'

const home = process.env.HOME || homedir()
const where = { home, env: process.env }
const CONFIG = process.env.CC_NOTIFIER_ENV || join(home, '.config/cc-notifier/env')
// 確認待ちのセッションの目印。中身は、待っているサブエージェントとツールの一覧（lib.mjs の answeredIndex）。
// ツールが動くたびにバックエンドへ送らずに済ませるために手元に置く
const WAITING = join(home, '.cache/cc-notifier/waiting')

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

const modified = (path) => {
  try {
    return statSync(path).mtimeMs
  } catch {
    return null
  }
}

async function main() {
  // 出来事の順は、送った順ではなく起きた順。送る前の処理（cmux に聞くなど）の長さが出来事ごとに違う
  const at = Date.now()
  const agent = AGENTS[process.argv[2] ?? 'claude']
  if (!agent) return
  const raw = await readStdin()
  const input = agent.normalize ? agent.normalize(raw) : raw
  if (typeof input?.session_id !== 'string' || !/^[\w-]+$/.test(input.session_id)) return
  const marker = join(WAITING, input.session_id)
  const waiting = readWaiting(marker)
  const event = agent.eventFor(input, waiting)
  if (!event) return

  const config = loadConfig(CONFIG)
  if (!config?.CC_NOTIFIER_BACKEND_URL || !config.CC_NOTIFIER_SHARED_SECRET) return

  const session = agent.open(input, event, where)
  if (session === false) return

  if (event === 'wait') {
    const added = agent.waitingFor(input)
    const others = (waiting ?? []).filter((w) => w.actor !== added.actor || w.tool !== added.tool)
    mkdirSync(WAITING, { recursive: true })
    writeFileSync(marker, JSON.stringify([...others, added]))
  } else if (event === 'resume') {
    // 本体とサブエージェントが同時に待っているときは、最後の 1 つに答えが出るまで、確認待ちのままにする
    const rest = waiting.filter((_, i) => i !== answeredIndex(waiting, input))
    if (rest.length > 0) {
      writeFileSync(marker, JSON.stringify(rest))
      return
    }
  } else {
    rmSync(marker, { force: true })
  }
  const marked = event === 'resume' ? modified(marker) : null

  // セッションの終わりと、エージェントがすぐ打ち切るフックは、間に合うように、cmux に聞かずに短い期限で送る
  const hurried = event === 'end' || agent.hurried(input)
  const body = buildEvent(event, input, {
    agent,
    at,
    env: process.env,
    config,
    name: session.name,
    workspace: hurried ? null : workspaceTitle(process.env),
    alive: aliveSessionIds(where),
    message: agent.messageFor(input, event),
    seconds: event === 'stop' ? agent.turnSeconds(input, at) : null,
  })
  const res = await fetch(`${config.CC_NOTIFIER_BACKEND_URL.replace(/\/+$/, '')}/v1/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.CC_NOTIFIER_SHARED_SECRET}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(hurried ? 2000 : 5000),
  })
  // 再開は、届いてから目印を消す。届かなければ、次のツールの実行でもう一度送る。
  // 送っているあいだに次の確認待ちが目印を書き直していたら、それは消さない
  if (event === 'resume' && res.ok && modified(marker) === marked) rmSync(marker, { force: true })
}

main().catch(() => {}).finally(() => process.exit(0))
