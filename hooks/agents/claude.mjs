// Claude Code のフックの入力を、バックエンドへ送る出来事に直す部品。

import { join } from 'node:path'
import { aliveSessionIds, answered, commonEventFor, readSessions, readTail } from '../lib.mjs'

/** 許可や質問で、本人の入力を待っていることを表す通知の種類 */
const WAITING = ['permission_prompt', 'elicitation_dialog', 'elicitation_url_dialog']

/** Claude Code が、動いているセッションを書くディレクトリ */
const sessionsDir = ({ home, env }) => join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'sessions')

/** この入力を起こしたサブエージェントの ID。セッションの本体なら空文字。 */
const actorOf = (input) => (typeof input?.agent_id === 'string' ? input.agent_id : '')

/**
 * 確認待ちの目印に書く内容。
 * Notification フックの入力には、どのツールの許可かを示す項目が無いので、通知の文面から読む。
 * 待っているのが本体かサブエージェントかは、入力にあるときだけ分かる。
 */
export function waitingFor(input) {
  return {
    actor: typeof input?.agent_id === 'string' ? input.agent_id : null,
    tool: /permission to use ([\w-]+)/.exec(input?.message ?? '')?.[1] ?? '',
  }
}

/** フックの入力が表す出来事の名前。送らないものは null。`waiting` は lib.mjs の commonEventFor と同じ。 */
export function eventFor(input, waiting) {
  switch (input?.hook_event_name) {
    case 'Notification':
      return WAITING.includes(input.notification_type) ? 'wait' : null
    case 'PostToolUseFailure':
      // 承認したツールが失敗で終わったときも、本人は答えている
      return answered(waiting, actorOf(input), input.tool_name) ? 'resume' : null
    case 'Interrupt':
      // 本人が止めた。Stop は届かない
      return 'stop'
    case 'StopFailure':
      // API のエラーで手番が終わった。Stop は届かない
      return 'fail'
    default:
      return commonEventFor(input, waiting, actorOf(input))
  }
}

/** 通知の本文。確認待ちでは通知の文面、手番の終わりでは最後の発言、失敗では画面に出たエラー。 */
export function messageFor(input, event) {
  if (event === 'wait') return input.message
  if (event === 'fail') return input.last_assistant_message || input.error_details || input.error
  return input.last_assistant_message
}

function isPrompt(entry) {
  if (entry?.type !== 'user' || entry.isMeta || entry.isCompactSummary) return false
  // バックグラウンドの作業の完了通知なども user として記録される。本人の入力だけを数える
  if (entry.origin?.kind ? entry.origin.kind !== 'human' : entry.promptSource === 'system') return false
  const content = entry.message?.content
  if (typeof content === 'string') return true
  return Array.isArray(content) && !content.some((block) => block?.type === 'tool_result')
}

/** 本人が最後に入力した時刻（ミリ秒）。読めなければ null。 */
export function turnStartedAt(transcriptPath) {
  const text = readTail(transcriptPath)
  if (text === null) return null
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    let entry
    try {
      entry = JSON.parse(lines[i])
    } catch {
      continue
    }
    if (!isPrompt(entry)) continue
    const at = Date.parse(entry.timestamp)
    return Number.isNaN(at) ? null : at
  }
  return null
}

/** 手番にかかった秒数。本人が止めた手番は、本人が見ているので 0（通知しない）。分からなければ null。 */
export function turnSeconds(input, now) {
  if (input.hook_event_name === 'Interrupt') return 0
  const started = turnStartedAt(input.transcript_path)
  return started === null ? null : Math.max(0, Math.round((now - started) / 1000))
}

/** このセッションのファイル。無ければ null。 */
export function findSession(sessionId, dir) {
  return readSessions(dir).sessions.find((s) => s.sessionId === sessionId) ?? null
}

/** 通知をタップしたときに開く URL。Remote Control につながっていなければ null。 */
export const sessionUrl = (env) => (env.CLAUDE_CODE_BRIDGE_SESSION_ID ? `https://claude.ai/code/${env.CLAUDE_CODE_BRIDGE_SESSION_ID}` : null)

/** エージェントの定義。項目の意味は index.mjs にある。 */
export const claude = {
  id: 'claude',
  command: 'claude',
  sessionEnv: 'CLAUDE_CODE_SESSION_ID',
  eventFor,
  waitingFor,
  messageFor,
  turnSeconds,
  url: sessionUrl,
  hurried: () => false,
  open(input, _event, where) {
    // `claude -p` のような、人が向き合っていないセッションは知らせない
    const session = findSession(input.session_id, sessionsDir(where))
    return session?.kind && session.kind !== 'interactive' ? false : { name: session?.name ?? null }
  },
  aliveSessionIds: (where) => aliveSessionIds(sessionsDir(where)),
}
