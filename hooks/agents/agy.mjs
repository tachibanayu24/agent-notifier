// Antigravity の CLI（agy）のフックの入力を、バックエンドへ送る出来事に直す部品。
//
// Claude Code、Codex と違うところ。
// - 入力の項目の名前が違う（conversationId、hookEventName、toolCall）。normalize でそろえる
// - 入力を受け取った合図（UserPromptSubmit）が無い。手番の最初のモデル呼び出しの前（PreInvocation）を、手番の始まりにする
// - コマンドの許可待ちには、フックが届かない。確認待ちとして拾えるのは、本人への質問（ask_question）だけ
// - 本人が止めた手番と、セッションの終わりには、フックが届かない
// - フックは、標準出力に JSON を返す決まり
// - 動いているセッションの一覧をファイルに残さないので、フックが自分で書く

import { actorOf, aliveTrackedSessionIds, commonEventFor, findAncestor, processArgs, readTail, remember, secondsSince, trackedDir } from '../lib.mjs'

/** 本人に質問するツール。答えるまで手番が止まる */
const QUESTION_TOOL = 'ask_question'
// 指示の文を渡す、起動のオプション
const PROMPT_OPTION = /\s(-p|--print|--prompt|-i|--prompt-interactive)(\s|=|$)/

/** 手番が、終わらないまま打ち切られた理由（エラー、モデルの呼び出しやトークンの上限） */
const FAILED = new Set(['ERROR', 'MAX_INVOCATIONS', 'MAX_FORCED_INVOCATIONS', 'MAX_TOKEN_BUDGET_EXCEEDED'])

/**
 * 入力の項目の名前を、ほかのエージェントとそろえる。
 * サブエージェントの会話は、親の会話（rootConversationId）のセッションの中の出来事として扱う
 */
export function normalize(raw) {
  if (!raw || typeof raw !== 'object') return raw
  const root = raw.rootConversationId || raw.conversationId
  return {
    ...raw,
    session_id: root,
    ...(raw.conversationId && raw.conversationId !== root ? { agent_id: raw.conversationId } : {}),
    cwd: raw.cwd || raw.workspacePaths?.[0] || '',
    hook_event_name: raw.hookEventName,
    tool_name: raw.toolCall?.name,
    tool_input: raw.toolCall?.args,
    transcript_path: raw.transcriptPath,
  }
}

/** フックの入力が表す出来事の名前。送らないものは null。`waiting` は lib.mjs の commonEventFor と同じ。 */
export function eventFor(input, waiting) {
  switch (input?.hook_event_name) {
    case 'PreInvocation':
      // 手番の中で、モデルはツールの結果を受け取るたびに呼ばれる。番号は手番ごとに 0 から始まる
      return input.invocationNum === 0 ? 'prompt' : null
    case 'PreToolUse':
      return input.tool_name === QUESTION_TOOL ? 'wait' : null
    case 'Stop':
      return FAILED.has(input.terminationReason) ? 'fail' : 'stop'
    default:
      return commonEventFor(input, waiting)
  }
}

/** 確認待ちの目印に書く内容。 */
export const waitingFor = (input) => ({
  actor: actorOf(input),
  tool: typeof input?.tool_name === 'string' ? input.tool_name : '',
})

/** 会話記録の行を、新しいほうから順に返す。読めない行は除く */
function* stepsFromEnd(transcriptPath) {
  const lines = readTail(transcriptPath)?.split('\n') ?? []
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]) continue
    try {
      yield JSON.parse(lines[i])
    } catch {
      // 末尾だけを読むので、最初の行は途中から始まっていることがある
    }
  }
}

/** 最後の発言。無ければ null。 */
export function lastMessage(transcriptPath) {
  for (const step of stepsFromEnd(transcriptPath)) {
    if (step?.type === 'USER_INPUT') return null
    if (step?.type === 'PLANNER_RESPONSE' && typeof step.content === 'string' && step.content.trim()) return step.content
  }
  return null
}

/** 通知の本文。質問では最初の質問、手番の終わりでは最後の発言、失敗ではエラーの文面。 */
export function messageFor(input, event) {
  if (event === 'wait') {
    const question = input?.tool_input?.questions?.[0]?.question
    return typeof question === 'string' && question.trim() ? question : null
  }
  // エラーの文面が無い打ち切り（上限に達した）では、打ち切られた理由を出す
  if (event === 'fail') return [input?.error, input?.terminationReason].find((v) => typeof v === 'string' && v.trim()) ?? null
  return event === 'stop' ? lastMessage(input?.transcript_path) : null
}

/** 手番にかかった秒数。会話記録の、最後の本人の入力の時刻から数える。分からなければ null。 */
export function turnSeconds(input, now) {
  for (const step of stepsFromEnd(input?.transcript_path)) {
    if (step?.type !== 'USER_INPUT') continue
    const at = Date.parse(step.created_at)
    return secondsSince(Number.isNaN(at) ? null : at, now)
  }
  return null
}

/**
 * 1 回の指示を実行して終わる起動（`agy -p`）のコマンドラインか。人が向き合っていない。
 * 指示の文は、起動のしかたを決めるオプションの後ろに来る。指示の文の中の `-p` を拾わないように、
 * 対話の起動（`-i`）も含めて、最初に出てくるオプションで決める
 */
export function isHeadless(args) {
  const first = PROMPT_OPTION.exec(args)
  return first !== null && first[1] !== '-i' && first[1] !== '--prompt-interactive'
}

/**
 * 共有サーバー（`agy server start` が起動する `agy server run`）のコマンドラインか。
 * 指示の文が `server run` で終わる起動を拾わないように、指示を渡すオプションがあれば違うとする
 */
export const isServer = (args) => /\sserver\s+run\s*$/.test(args) && !PROMPT_OPTION.test(args)

/**
 * フックの返事。何も変えない。返さないと、Antigravity はフックの失敗として記録する。
 * ツールの前のフックでは、ふつうの許可の確認に任せることを明示する（1.5.30 より前は、空の返事をツールの拒否として扱う）
 */
export const reply = (raw) => (raw?.hookEventName === 'PreToolUse' ? '{"decision":"allow"}' : '{}')

/** エージェントの定義。項目の意味は index.mjs にある。 */
export const agy = {
  id: 'agy',
  command: 'agy',
  sessionEnv: 'ANTIGRAVITY_CONVERSATION_ID',
  reply,
  normalize,
  eventFor,
  waitingFor,
  messageFor,
  turnSeconds,
  // スマホから開ける先が無い
  url: () => null,
  hurried: () => false,
  open(input, event, { home }) {
    const process = findAncestor([agy.command])
    const args = process === null ? '' : processArgs(process.pid)
    if (isHeadless(args)) return false
    // 共有サーバーは、起動したときに過去の会話を読み込んで、その開始を知らせる。人が始めたセッションではない
    if (event === 'start' && isServer(args)) return false
    // セッションの終わりにフックが届かないので、プロセスが終わったことで、セッションが終わったと分かるようにする
    remember(trackedDir(home, agy.id), input.session_id, process)
    return { name: null }
  },
  aliveSessionIds: ({ home }) => aliveTrackedSessionIds(trackedDir(home, agy.id)),
}
