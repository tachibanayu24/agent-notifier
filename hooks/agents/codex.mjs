// Codex のフックの入力を、バックエンドへ送る出来事に直す部品。
//
// Claude Code と違うところ。
// - 確認待ちは、Notification ではなく PermissionRequest で届く
// - 本人への質問には専用のフックが無いので、質問のツールが動く前の PreToolUse で拾う
// - 動いているセッションの一覧をファイルに残さないので、フックが自分で書く

import { execFileSync } from 'node:child_process'
import { closeSync, openSync, readdirSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { actorOf, aliveTrackedSessionIds, commonEventFor, findAncestor, forget, processArgs, readTail, remember, secondsSince, stoppedByUser, trackedDir } from '../lib.mjs'

const HEAD_BYTES = 1_000_000
const SESSION_ENV = 'CODEX_SESSION_ID'
/** 本人に質問するツール。答えるまで手番が止まる */
const QUESTION_TOOL = 'request_user_input'
/**
 * 本人に質問するツールのうち、答えを待たずに終わるもの（0.180.0 の既定のモデルはこちらを使う）。
 * 質問を出した時点でツールは終わり、手番も終わる。本人は、次の入力で答える
 */
const ASYNC_QUESTION_TOOL = 'request_user_input_async'

/** 動いているセッションを書き残すディレクトリ */
const sessionsDir = (home) => trackedDir(home, 'codex')

/** フックの入力が表す出来事の名前。送らないものは null。`waiting` は lib.mjs の commonEventFor と同じ。 */
export function eventFor(input, waiting) {
  switch (input?.hook_event_name) {
    case 'PermissionRequest':
      return 'wait'
    case 'PreToolUse':
      return input.tool_name === QUESTION_TOOL || input.tool_name === ASYNC_QUESTION_TOOL ? 'wait' : null
    default:
      return commonEventFor(input, waiting)
  }
}

/** 確認待ちの目印に書く内容。 */
export const waitingFor = (input) => ({
  actor: actorOf(input),
  tool: typeof input?.tool_name === 'string' ? input.tool_name : '',
  ...(input?.tool_name === ASYNC_QUESTION_TOOL ? { untilPrompt: true } : {}),
})

/**
 * 確認待ちの通知の本文。許可では、求めている理由。無ければツールの名前。質問では、最初の質問。
 * 実行しようとしているコマンドは、トークンなどを含むことがあるので本文にしない。
 */
export function waitMessage(input) {
  const { description, questions } = input?.tool_input ?? {}
  // 答えを待たずに終わる質問のツールでは、質問の文が title に入る
  const question = Array.isArray(questions) ? (questions[0]?.question ?? questions[0]?.title) : null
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

const ID = /^[\w-]+$/
// 本人の `~/.sqliterc` で出力の形が変わらないようにする
const SQLITE_OPTIONS = ['-readonly', '-init', '/dev/null', '-batch', '-noheader', '-list']

/**
 * このマシンを ChatGPT アプリにつないだときの ID（アプリの URL の `hostId`）。つないでいなければ null。
 * Codex が状態を持つデータベース（`state_<数字>.sqlite`）の `remote_control_enrollments` から読む。
 * 文書には無い保存先なので、読めなければ、つないでいないものとして扱う
 */
export function remoteHostId(env) {
  const home = env?.CODEX_HOME || (env?.HOME ? join(env.HOME, '.codex') : null)
  if (!home) return null
  try {
    const db = readdirSync(home)
      .filter((name) => /^state_\d+\.sqlite$/.test(name))
      .sort((a, b) => parseInt(b.slice(6), 10) - parseInt(a.slice(6), 10))[0]
    if (!db) return null
    const sql = 'SELECT environment_id FROM remote_control_enrollments WHERE environment_id IS NOT NULL AND remote_control_enabled IS NOT 0 ORDER BY updated_at DESC LIMIT 1'
    const id = execFileSync('sqlite3', [...SQLITE_OPTIONS, join(home, db), sql], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return ID.test(id) ? id : null
  } catch {
    return null
  }
}

/**
 * スマホの ChatGPT アプリで、このセッションを開く URL。
 * セッションの ID が分からないときと、このマシンを ChatGPT アプリにつないでいないときは null。
 * `hostId` の無い URL は、アプリの Codex の一覧までしか開かない
 */
export function sessionUrl(env, input) {
  const id = input?.session_id ?? env?.[SESSION_ENV]
  if (typeof id !== 'string' || !ID.test(id)) return null
  const host = remoteHostId(env)
  return host ? `https://chatgpt.com/codex/remote/thread/${id}?hostId=${host}` : null
}

/** 常駐の `codex app-server` のコマンドラインか */
export const isDaemon = (args) => /(^|\s)app-server(\s|$)/.test(args)

/** エージェントの定義。項目の意味は index.mjs にある。 */
export const codex = {
  id: 'codex',
  command: 'codex',
  sessionEnv: SESSION_ENV,
  eventFor,
  waitingFor,
  messageFor,
  turnSeconds,
  url: sessionUrl,
  // Codex は、この 2 つのフックを長くても 3 秒で打ち切る
  hurried: (input) => input.hook_event_name === 'Interrupt' || input.hook_event_name === 'SessionEnd',
  open(input, event, { home }) {
    // 会話記録を残さないセッションは、Codex が自分で使うもの（入力の候補を作る、など）。人が向き合っていない
    if (!input.transcript_path || isHeadless(input.transcript_path)) return false
    const dir = sessionsDir(home)
    // 引数なしで起動した codex は、常駐の `codex app-server` にセッションを任せる。フックはその子として動くので、
    // 環境変数は、最初に常駐のプロセスを起動した端末のもの。プロセスも、セッションが終わっても生き続ける
    const process = findAncestor([codex.command])
    const daemon = process !== null && isDaemon(processArgs(process.pid))
    if (event === 'end') forget(dir, input.session_id)
    else remember(dir, input.session_id, daemon ? null : process)
    return { name: null, detached: daemon }
  },
  aliveSessionIds: ({ home }) => aliveTrackedSessionIds(sessionsDir(home)),
}
