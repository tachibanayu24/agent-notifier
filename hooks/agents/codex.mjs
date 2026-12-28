// Codex のフックの入力を、バックエンドへ送る出来事に直す部品。
//
// Claude Code と違うところ。
// - 確認待ちは、Notification ではなく PermissionRequest で届く
// - 本人が手番を止めると、Stop ではなく Interrupt が届く
// - 動いているセッションの一覧をファイルに残さないので、フックが自分で書く

import { closeSync, openSync, readSync } from 'node:fs'
import { aliveTrackedSessionIds, commonEventFor, findAncestor, forget, readTail, remember, trackedDir } from '../lib.mjs'

const HEAD_BYTES = 1_000_000

/** フックの入力が表す出来事の名前。送らないものは null。`waiting` は lib.mjs の commonEventFor と同じ。 */
export function eventFor(input, waiting) {
  switch (input?.hook_event_name) {
    case 'PermissionRequest':
      return 'wait'
    case 'Interrupt':
      return 'stop'
    default:
      return commonEventFor(input, waiting)
  }
}

/** 許可を待っているツールの名前。 */
export const waitingTool = (input) => (typeof input?.tool_name === 'string' ? input.tool_name : '')

/** 通知の本文にする、許可を求めている理由。無ければ、実行しようとしているコマンドかツールの名前。 */
export function permissionMessage(input) {
  const { description, command } = input?.tool_input ?? {}
  return [description, command, input?.tool_name].find((v) => typeof v === 'string' && v.trim()) ?? null
}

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
  if (input.hook_event_name === 'Interrupt') return 0
  const started = turnStartedAt(input.transcript_path, input.turn_id)
  return started === null ? null : Math.max(0, Math.round((now - started) / 1000))
}

/** `codex exec` のような、人が向き合っていないセッションか。記録の 1 行目にある、起動のしかたで見分ける。 */
export function isHeadless(transcriptPath) {
  try {
    const fd = openSync(transcriptPath, 'r')
    try {
      const buffer = Buffer.alloc(HEAD_BYTES)
      const text = buffer.toString('utf8', 0, readSync(fd, buffer, 0, HEAD_BYTES, 0))
      return JSON.parse(text.split('\n', 1)[0]).payload?.source === 'exec'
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
  waitingTool,
  waitMessage: permissionMessage,
  turnSeconds,
  // スマホから開ける先が無い
  url: () => null,
  open(input, event, home) {
    if (isHeadless(input.transcript_path)) return false
    const dir = trackedDir(home, codex.id)
    if (event === 'end') forget(dir, input.session_id)
    else remember(dir, input.session_id, findAncestor([codex.command]))
    return { name: null }
  },
  aliveSessionIds: (home) => aliveTrackedSessionIds(trackedDir(home, codex.id)),
}
