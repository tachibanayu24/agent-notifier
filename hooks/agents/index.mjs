// 対応しているエージェントの一覧。
//
// エージェントを足すときは、agents/<名前>.mjs に次の形の定義を書いて、ここに並べる。
// フックの設定では、コマンドの最後にその `id` を付けて呼ぶ。
//
//   id               出来事に付けて送る名前。アプリはこれで表示を選ぶ
//   command          エージェントのプロセスの名前
//   sessionEnv       エージェントが、自分の起動したコマンドに渡す、セッションの ID の環境変数
//   eventFor(input, waiting)   フックの入力が表す出来事の名前。送らないものは null
//   waitingTool(input)         確認待ちの入力から読んだ、許可を待っているツールの名前。分からなければ空文字
//   waitMessage(input)         確認待ちの通知の本文
//   turnSeconds(input, now)    手番にかかった秒数。分からなければ null
//   url(env)                   スマホでこのセッションを開く URL。無ければ null
//   open(input, event, home)   送ってよいセッションなら `{name}`（セッションの名前。無ければ null）、
//                              人が向き合っていないセッションなら false。
//                              動いているセッションの一覧を残さないエージェントは、ここで書き残す
//   aliveSessionIds(home)      このマシンで生きているセッションの ID。分からなければ null

import { findAncestor } from '../lib.mjs'
import { claude } from './claude.mjs'
import { codex } from './codex.mjs'

export const AGENTS = { claude, codex }

const list = Object.values(AGENTS)

/** このマシンで生きている、すべてのエージェントのセッション。どれかが分からなければ null。 */
export function aliveSessionIds(home) {
  const ids = list.map((agent) => agent.aliveSessionIds(home))
  return ids.every(Boolean) ? ids.flat() : null
}

/**
 * このコマンドを呼んだエージェント。エージェントの外から呼ばれたときは null。
 * エージェントが別のエージェントを起動すると、環境変数は両方のものが残る。
 * そのときは、親のプロセスをたどって近いほうを選ぶ。
 */
export function callingAgent(env, ancestor = (commands) => findAncestor(commands, { depth: 12 })) {
  const candidates = list.filter((agent) => env[agent.sessionEnv])
  if (candidates.length <= 1) return candidates[0] ?? null
  const nearest = ancestor(candidates.map((agent) => agent.command))
  return candidates.find((agent) => agent.command === nearest?.command) ?? candidates[0]
}
