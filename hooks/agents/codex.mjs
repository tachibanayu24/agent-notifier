// Codex のフックの入力を、バックエンドへ送る出来事に直す部品。
//
// Claude Code と違うところ。
// - 確認待ちは、Notification ではなく PermissionRequest で届く
// - 本人への質問には専用のフックが無いので、質問のツールが動く前の PreToolUse で拾う
// - 動いているセッションの一覧をファイルに残さないので、フックが自分で書く

import { closeSync, existsSync, mkdirSync, openSync, readSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { actorOf, aliveTrackedSessionIds, commonEventFor, findAncestor, forget, readTail, remember, secondsSince, stoppedByUser, trackedDir } from '../lib.mjs'

const HEAD_BYTES = 1_000_000
/** 本人に質問するツール。答えるまで手番が止まる */
const QUESTION_TOOL = 'request_user_input'

/**
 * 動いているセッションを書き残すディレクトリ。
 * 前のバージョンのフックは別の場所に書いていた。そのまま読まなくなると、動いているセッションが落ちたものとして消されるので、引き継ぐ
 */
function sessionsDir(home) {
  const dir = trackedDir(home, 'codex')
  const old = join(home, '.cache/cc-notifier/codex-sessions')
  if (!existsSync(dir) && existsSync(old)) {
    try {
      mkdirSync(dirname(dir), { recursive: true })
      renameSync(old, dir)
    } catch {
      // 同時に動くほかのフックが先に移した
    }
  }
  return dir
}

/** フックの入力が表す出来事の名前。送らないものは null。`waiting` は lib.mjs の commonEventFor と同じ。 */
export function eventFor(input, waiting) {
  switch (input?.hook_event_name) {
    case 'PermissionRequest':
      return 'wait'
    case 'PreToolUse':
      return input.tool_name === QUESTION_TOOL ? 'wait' : null
    default:
      return commonEventFor(input, waiting)
  }
}

/** 確認待ちの目印に書く内容。 */
export const waitingFor = (input) => ({ actor: actorOf(input), tool: typeof input?.tool_name === 'string' ? input.tool_name : '' })

/**
 * 確認待ちの通知の本文。許可では、求めている理由。無ければツールの名前。質問では、最初の質問。
 * 実行しようとしているコマンドは、トークンなどを含むことがあるので本文にしない。
 */
export function waitMessage(input) {
  const { description, questions } = input?.tool_input ?? {}
  const question = Array.isArray(questions) ? questions[0]?.question : null
  return [description, question, input?.tool_name].find((v) => typeof v === 'string' && v.trim()) ?? null
}

export const messageFor = (input, event) => (event === 'wait' ? waitMessage(input) : input.last_assistant_message)

/**
 * この手番が始まった時刻（ミリ秒）。分からなければ null。
 * 手番の途中に足した入力では変わらない。
 */
export function turnStartedAt(transcriptPath, turnId) {
  const lines = readTail(transcriptPath)?.split('\n') ?? []
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"task_started"')) continue
    let payload
    try {
      payload = JSON.parse(lines[i]).payload
    } catch {
      continue
    }
    if (payload?.type !== 'task_started' || (turnId && payload.turn_id !== turnId)) continue
    return Number.isFinite(payload.started_at) ? payload.started_at * 1000 : null
  }
  return null
}

/** 手番にかかった秒数。本人が止めた手番は、本人が見ているので 0（通知しない）。分からなければ null。 */
export function turnSeconds(input, now) {
  if (stoppedByUser(input)) return 0
  return secondsSince(turnStartedAt(input.transcript_path, input.turn_id), now)
}

/**
 * `codex exec` のような、人が向き合っていないセッションか。記録の 1 行目にある、起動のしかたで見分ける。
 * `codex exec` のサブエージェントの記録は、`source` がサブエージェントの情報になるので、`originator` も見る。
 */
export function isHeadless(transcriptPath) {
  try {
    const fd = openSync(transcriptPath, 'r')
    try {
      const buffer = Buffer.alloc(HEAD_BYTES)
      const text = buffer.toString('utf8', 0, readSync(fd, buffer, 0, HEAD_BYTES, 0))
      const { source, originator } = JSON.parse(text.split('\n', 1)[0]).payload ?? {}
      return source === 'exec' || originator === 'codex_exec'
    } finally {
      closeSync(fd)
    }
  } catch {
    return false
  }
}

/** エージェントの定義。項目の意味は index.mjs にある。 */
export const codex = {
  id: 'codex',
  command: 'codex',
  sessionEnv: 'CODEX_SESSION_ID',
  eventFor,
  waitingFor,
  messageFor,
  turnSeconds,
  // スマホから開ける先が無い
  url: () => null,
  // Codex は、この 2 つのフックを長くても 3 秒で打ち切る
  hurried: (input) => input.hook_event_name === 'Interrupt' || input.hook_event_name === 'SessionEnd',
  open(input, event, { home }) {
    if (isHeadless(input.transcript_path)) return false
    const dir = sessionsDir(home)
    if (event === 'end') forget(dir, input.session_id)
    else remember(dir, input.session_id, findAncestor([codex.command]))
    return { name: null }
  },
  aliveSessionIds: ({ home }) => aliveTrackedSessionIds(sessionsDir(home)),
}
