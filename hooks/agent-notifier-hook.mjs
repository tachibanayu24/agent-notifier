#!/usr/bin/env node
// エージェント（Claude Code、Codex、Antigravity）のフックから呼ばれ、セッションに起きたことを agent-notifier のバックエンドへ送る。
//   agent-notifier-hook.mjs <エージェント>    claude（省いたときも）、codex、agy。一覧は agents/index.mjs
//   agent-notifier-hook.mjs codex <JSON>     Codex の `notify` から呼ばれたとき。JSON は Codex が最後の引数に足す
//
// 設定は ~/.config/agent-notifier/env（AGENT_NOTIFIER_BACKEND_URL、AGENT_NOTIFIER_SHARED_SECRET、
// 任意で AGENT_NOTIFIER_MACHINE）。無いマシンでは何もしない。
// フックが失敗するとセッションの邪魔になるので、何が起きても黙って成功で終わる。

import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { AGENTS, aliveSessionIds } from './agents/index.mjs'
import { RETRIES, actorOf, addWaiting, announceWaiting, answered, backendUrl, dropWaiting, buildEvent, clearWaiting, clearWaitingExcept, clip, loadConfig, readWaiting, stoppedByUser, takeWaiting, workspaceTitle } from './lib.mjs'

const home = process.env.HOME || homedir()
const where = { home, env: process.env }
const CONFIG = process.env.AGENT_NOTIFIER_ENV || join(home, '.config/agent-notifier/env')
// 確認待ちのセッションの目印。セッションごとのディレクトリに、待っているサブエージェントとツールを 1 件 1 ファイルで置く
// （lib.mjs の readWaiting）。ツールが動くたびにバックエンドへ送らずに済ませるために手元に置く
const WAITING = join(home, '.cache/agent-notifier/waiting')

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** 本人に知らせた確認待ちか。許可を求めただけで、まだ知らせていないものは、状態にも通知にも関係しない */
const told = (w) => !w.quiet

/** 質問を出してからこの長さ（ミリ秒）のうちに終わった手番は、質問を出して終わっただけとみなす */
const STILL_ASKING_MS = 30_000

/** フックが始まってから終わるまでの長さの上限（ミリ秒）。エージェントは、登録された期限（10 秒）でフックを打ち切る */
const BUDGET_MS = 9000

/**
 * バックエンドへ送る。届かなかったとき（つながらない、5xx）は、`timeouts` の数だけ試す。
 * 同じ本文（同じ ID）で送るので、応答だけが失われたときは、バックエンドが重複として捨てる。
 * 確認待ちは、送れないと、本人が気づくまで次の出来事が起きない。
 * `deadline` を過ぎる送信はしない（打ち切られると、黙って成功で終わることも、目印を戻すこともできない）
 */
async function post(url, secret, body, timeouts, deadline) {
  let res = null
  for (const limit of timeouts) {
    const timeout = Math.min(limit, deadline - Date.now())
    if (timeout < 500) break
    try {
      res = await fetch(`${url}/v1/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      })
      if (res.status < 500) return res
    } catch {
      res = null
    }
  }
  return res
}

async function main() {
  // 出来事の順は、送った順ではなく起きた順。送る前の処理（cmux に聞くなど）の長さが出来事ごとに違う
  const at = Date.now()
  const agent = AGENTS[process.argv[2] ?? 'claude']
  if (!agent) return
  const raw = agent.notified && process.argv.length > 3 ? agent.notified(JSON.parse(process.argv[3]), where) : await readStdin()
  received = raw
  const input = agent.normalize ? agent.normalize(raw) : raw
  if (typeof input?.session_id !== 'string' || !/^[\w-]+$/.test(input.session_id)) return
  const marker = join(WAITING, input.session_id)
  const waiting = readWaiting(marker)
  const event = agent.eventFor(input, waiting)
  if (!event) return
  // サブエージェントのフックも、親と同じ session_id で届く。サブエージェントが指示を受けた、終わった、失敗した、は
  // セッションの手番の始まりや終わりではない。本人に関係するのは、確認待ちとその答えだけ
  if (actorOf(input) !== '' && !['request', 'wait', 'resume'].includes(event)) return

  // `sent` は実際に送る出来事。`restore` は、送れなかったときに戻す目印
  let sent = event
  let sentAt = at
  // 確認待ちの本文は、目印に書くので先に作る。ほかの本文（会話記録を読むものがある）は、送ると決まってから作る
  let message = event === 'wait' || event === 'request' ? agent.messageFor(input, event) : null
  let restore = null
  // 確認待ちの目印は、設定やプロセスを調べる前に書く。並んで動く、ほかの待ちの答えのフックが、
  // この待ちを見落として再開を送ると、先に始まったこのフックの確認待ちは、古い出来事として捨てられる
  let added = null
  if (event === 'wait' || event === 'request') {
    // 許可を求めた時点で書いてある待ちの通知なら、その目印を、いま知らせたものにする（同じ許可の通知がまた届いたときも）。
    // 書き直せなかったら、ほかの通知のフックが先に書き直したか、答えが先に出た。ほかの待ちの通知かもしれないので、選び直す
    const find = () => (event === 'wait' ? (agent.announces?.(input, readWaiting(marker), at) ?? null) : null)
    let known = find()
    if (!known) added = addWaiting(marker, { ...agent.waitingFor(input), message: typeof message === 'string' ? clip(message, 1000) : null })
    for (let i = 0; known && !added && i < RETRIES; i++) {
      added = announceWaiting(marker, known)
      if (!added) known = find()
    }
    if (!added) return
  }
  const cancel = () => added && dropWaiting(marker, added)

  const config = loadConfig(CONFIG)
  const url = backendUrl(config)
  if (!url || !config.AGENT_NOTIFIER_SHARED_SECRET) return cancel()

  const session = agent.open(input, event, where)
  if (session === false) return cancel()

  if (event === 'request') return
  if (event !== 'wait') message = agent.messageFor(input, event)
  if (event === 'wait') {
    // 目印は書いてある
  } else if (event === 'resume') {
    const taken = takeWaiting(marker, waiting, input, agent.answeredBy ?? answered).filter(told).sort((a, b) => (a.file < b.file ? -1 : 1))
    if (taken.length === 0) return
    // 外してから読み直す（同時に答えが出たときに、どちらのフックも送らずに終わらないように）
    const remaining = readWaiting(marker)?.findLast(told)
    if (remaining) {
      // 本体とサブエージェントが同時に待っているときは、最後の 1 つに答えが出るまで、確認待ちのままにする。
      // 通知に出ているのは、最後に届いた待ちの本文。それに答えが出たときだけ、残っている待ちの本文で出し直す
      // （先に届いたほうに答えが出たのなら、通知はもう残っている待ちのもの）
      const last = taken.at(-1)
      if (remaining.file > last.file || !remaining.message || remaining.message === last.message) return
      sent = 'wait'
      message = remaining.message
    } else {
      // 答えは出ているので、次に動いたのがどのツールでも送り直す
      restore = { actor: null, tool: '', resend: true, message: taken.at(-1).message }
      // 本体の手番が終わったあとのサブエージェントの待ちだったら、待機に戻す。待ちを外したあとに調べる
      // （並んで動く本体の Stop は、待ちが残っていれば何も送らない）
      if (session.idle?.()) sent = 'stop'
    }
  } else if (['prompt', 'stop', 'fail'].includes(event) && !stoppedByUser(input)) {
    // 本人の次の入力まで続く確認待ち（答えを待たずに終わる質問）と、サブエージェントの確認待ちがあるあいだは、
    // 本体の手番が始まっても終わっても、確認待ちのままにする（手番の終わりを送ると、端末が確認待ちの通知を消す）
    const keeps = (w) => (w.untilPrompt && event !== 'prompt') || (event !== 'fail' && agent.outlives?.(w, input))
    const asked = clearWaitingExcept(marker, waiting, keeps).findLast(told)
    if (asked?.untilPrompt) {
      // 質問のすぐあとに終わった手番は、質問の通知が出たばかりなので、何も送らない。
      // 質問のあとも作業を続けてから終わった手番は、終わったことが分かるように、最後の発言を本文にして確認待ちを送り直す
      if (at - asked.at < STILL_ASKING_MS) return
      sent = 'wait'
      message = message || asked.message
    } else if (asked) {
      // 通知に出ているのが、いま片付けた待ちのときだけ、残っている待ちの本文で出し直す
      if (asked === waiting.findLast(told)) return
      sent = 'wait'
      message = asked.message
    } else if (waiting?.some((w) => told(w) && keeps(w))) {
      // 続いているはずの待ちに、並んで動くフックで答えが出た。もう次の待ちがあれば、確認待ちのままにする
      if (readWaiting(marker)?.some(told)) return
      // 無ければ、そのフックが本体の停止を知らずに送った再開より、後に起きたことにする
      sentAt = Date.now()
    }
  } else {
    clearWaiting(marker)
  }

  // セッションの終わりと、エージェントがすぐ打ち切るフックは、間に合うように、cmux に聞かずに短い期限で送る
  const hurried = event === 'end' || agent.hurried(input)
  const body = buildEvent(sent, input, {
    agent,
    id: randomUUID(),
    at: sentAt,
    env: process.env,
    config,
    name: session.name,
    workspace: hurried || session.detached ? null : workspaceTitle(process.env),
    alive: aliveSessionIds(where),
    message,
    // 確認待ちから待機に戻すだけのときは、完了を通知しない
    seconds: event === 'stop' ? agent.turnSeconds(input, at) : 0,
  })
  const res = await post(url, config.AGENT_NOTIFIER_SHARED_SECRET, body, hurried ? [2000] : [4000, 3000], at + BUDGET_MS)
  // 再開が届かなかったら、目印を戻す。次のツールの実行でもう一度送る
  if (restore && !res?.ok) addWaiting(marker, restore)
}

/** フックの入力。読めなかったときは null */
let received = null

main()
  .catch(() => {})
  .finally(() => {
    // 返事を待つエージェントには、送れたかどうかに関係なく、何も変えないという返事を返す
    const reply = AGENTS[process.argv[2] ?? 'claude']?.reply?.(received)
    if (reply) process.stdout.write(reply, () => process.exit(0))
    else process.exit(0)
  })
