// Codex のフックの入力を、バックエンドへ送る出来事に直す部品。
//
// Claude Code と違うところ。
// - 確認待ちは、Notification ではなく PermissionRequest で届く
//   （自動レビュアーが答えるものも届くので、会話記録を見て除く）
// - 本人への質問には専用のフックが無いので、質問のツールが動く前の PreToolUse で拾う
// - `/review` は、終わっても Stop を呼ばないので、設定の `notify` で拾う
// - 動いているセッションの一覧をファイルに残さないので、フックが自分で書く

import { execFileSync } from 'node:child_process'
import { closeSync, openSync, readdirSync, readFileSync, readSync, rmSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { actorOf, aliveTrackedSessionIds, commonEventFor, entriesFromEnd, findAncestor, fingerprint, forget, privateDir, processArgs, readTail, remember, replaceFile, secondsSince, stoppedByUser, touch, trackedDir, within } from '../lib.mjs'

const HEAD_BYTES = 1_000_000
const SESSION_ENV = 'CODEX_SESSION_ID'
/** セッション、手番、マシンの ID に使われる文字だけか */
const ID = /^[\w-]+$/
/** 本人に質問するツール。答えるまで手番が止まる */
const QUESTION_TOOL = 'request_user_input'
/**
 * 本人に質問するツールのうち、答えを待たずに終わるもの（0.180.0 の既定のモデルはこちらを使う）。
 * 質問を出した時点でツールは終わり、手番も終わる。本人は、次の入力で答える
 */
const ASYNC_QUESTION_TOOL = 'request_user_input_async'

/** 動いているセッションを書き残すディレクトリ */
const sessionsDir = (home) => trackedDir(home, 'codex')
/** 終わりを待っている `/review` の手番を書き残すディレクトリ。手番 1 つを、手番の ID を名前にした 1 ファイルで置く */
const reviewsDir = (home) => join(home, '.cache/agent-notifier/codex-reviews')

/** MCP のツールの名前の始まり。組み込みのツールと違い、入力の項目はすべて、ツールに渡す引数 */
const MCP_TOOL = 'mcp__'
/** ChatGPT のアプリのツール。レビュアーをアプリごとに変えられて、どちらに回るかが会話記録からは分からない */
const APP_TOOL = 'mcp__codex_apps__'

/** 通信の許可で、求めている理由の代わりに入る、送り先の前の部分 */
const NETWORK_ACCESS = 'network-access '

/** 許可を自動レビュアーに回す設定か。ほかの方針（`untrusted` など）では、レビュアーが `auto_review` でも本人に回る */
const routesToReviewer = (settings) =>
  settings?.approvals_reviewer === 'auto_review' && (settings.approval_policy === 'on-request' || Boolean(settings.approval_policy?.granular))

/**
 * 許可を求めるこの入力に、本人ではなく自動レビュアーが答えるか。言い切れなければ false（確認待ちとして送る）。
 * レビュアーの種類はフックの入力に無い。設定ファイルに無いときの既定値も、起動時の引数による変更もあるので、
 * 会話記録に Codex が書いた、有効な設定を見る。
 * 手番の途中でレビュアーを切り替えると、セッションの設定だけが先に変わる。両方が自動レビュアーのときだけ、そうみなす。
 * `record` は会話記録の末尾（読めなければ null）
 */
export function autoReviewed(input, record) {
  if (!input.turn_id || input.tool_name?.startsWith(APP_TOOL)) return false
  let session
  const lines = record?.split('\n') ?? []
  if (lines.pop() !== '') return false // 最後の行が書きかけ。新しい設定かもしれない
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"thread_settings_applied"') && !lines[i].includes('"turn_context"')) continue
    let entry
    try {
      entry = JSON.parse(lines[i])
    } catch {
      return false // 壊れた設定。古い設定まで遡らない
    }
    const { type, payload } = entry
    if (type === 'event_msg' && payload?.type === 'thread_settings_applied') session ??= payload.thread_settings ?? {}
    else if (type === 'turn_context' && payload?.turn_id === input.turn_id) return routesToReviewer(payload) && routesToReviewer(session)
  }
  return false
}

/** 許可を求める入力に、自動レビュアーが答えるかどうか（`auto_reviewed`）を足す。eventFor がファイルを読まずに決められるようにする */
export const normalize = (input) =>
  input?.hook_event_name === 'PermissionRequest' ? { ...input, auto_reviewed: autoReviewed(input, readTail(input.transcript_path)) } : input

/** フックの入力が表す出来事の名前。送らないものは null。`waiting` は lib.mjs の commonEventFor と同じ。 */
export function eventFor(input, waiting) {
  switch (input?.hook_event_name) {
    case 'PermissionRequest':
      return input.auto_reviewed ? null : 'wait'
    case 'PreToolUse':
      return input.tool_name === QUESTION_TOOL || input.tool_name === ASYNC_QUESTION_TOOL ? 'wait' : null
    default:
      return commonEventFor(input, waiting)
  }
}

/**
 * 許可を求めたときと、動いたあとで、入力が同じだと言えるコマンドか。
 * 同じ Bash でも、通信の許可では、コマンドが分からずに送り先が入っていることがある。
 * ほかのツールの入力は、同じとは限らない（apply_patch は、許可を求めるときだけ末尾の改行が落ちる）
 */
const comparable = ({ tool_name, tool_input }) =>
  tool_name === 'Bash' && typeof tool_input?.command === 'string' && !tool_input.description?.startsWith?.(NETWORK_ACCESS)

/**
 * 確認待ちの目印に書く内容。
 * PermissionRequest には tool_use_id が無いので、コマンドの許可では、コマンドで対応を取る。質問（PreToolUse）にはある。
 * サブエージェントの待ちには、続いているかを後で確かめるために（outlives）、会話記録と手番の ID も書く
 */
export const waitingFor = (input) => ({
  actor: actorOf(input),
  tool: typeof input?.tool_name === 'string' ? input.tool_name : '',
  ...(input?.tool_use_id ? { id: input.tool_use_id } : {}),
  ...(input && comparable(input) ? { input: fingerprint({ command: input.tool_input.command }) } : {}),
  ...(actorOf(input) && input.turn_id ? { turn: { id: input.turn_id, transcript: input.transcript_path } } : {}),
  ...(input?.tool_name === ASYNC_QUESTION_TOOL ? { untilPrompt: true } : {}),
})

/** 会話記録の末尾に、この手番の終わりがあるか。会話記録を読めなければ、終わったものとして扱う */
function turnEnded({ id, transcript }) {
  const lines = readTail(transcript)?.split('\n')
  if (!lines) return true
  return lines.some((line) => {
    if (!line.includes('"turn_aborted"') && !line.includes('"task_complete"')) return false
    try {
      const { type, payload } = JSON.parse(line)
      return type === 'event_msg' && ['turn_aborted', 'task_complete'].includes(payload?.type) && payload.turn_id === id
    } catch {
      return false
    }
  })
}

/**
 * 本体の手番が始まっても終わっても続く確認待ちか。サブエージェントは、本体が止まっても動き続ける。
 * 許可を断られたサブエージェントの手番は打ち切られるが、フックが呼ばれないので、会話記録で確かめる
 */
export const outlives = (w) => Boolean(w.actor && w.turn) && !turnEnded(w.turn)

/** 通信の送り先（URL か、`ホスト名:ポート`）のホスト名。読み取れなければ null */
function hostOf(target) {
  try {
    return new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(target) ? target : `https://${target}`).hostname || null
  } catch {
    return null
  }
}

/**
 * 確認待ちの通知の本文。許可では、求めている理由。無ければツールの名前。質問では、最初の質問。
 * 実行しようとしているコマンド、MCP ツールの引数、通信の送り先のホスト名より後ろは、トークンなどを含むことがあるので本文にしない。
 */
export function waitMessage(input) {
  const tool = typeof input?.tool_name === 'string' ? input.tool_name : ''
  if (tool.startsWith(MCP_TOOL)) return tool
  const { description, questions } = input?.tool_input ?? {}
  if (typeof description === 'string' && description.startsWith(NETWORK_ACCESS)) {
    const host = hostOf(description.slice(NETWORK_ACCESS.length).trim())
    return (host ? `${tool} (${host})` : tool).trim() || null
  }
  // 答えを待たずに終わる質問のツールでは、質問の文が title に入る
  const question = Array.isArray(questions) ? (questions[0]?.question ?? questions[0]?.title) : null
  return [description, question, tool].find((v) => typeof v === 'string' && v.trim()) ?? null
}

export const messageFor = (input, event) => (event === 'wait' ? waitMessage(input) : input.last_assistant_message)

/**
 * この手番が始まった時刻（ミリ秒）。分からなければ null。
 * 手番の途中に足した入力では変わらない。
 */
export function turnStartedAt(transcriptPath, turnId) {
  for (const { payload } of entriesFromEnd(transcriptPath, '"task_started"')) {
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

/** 会話記録の 1 行目にある、セッションの起動のしかた（`source`、`originator`）。読めなければ空 */
function readMeta(transcriptPath) {
  try {
    const fd = openSync(transcriptPath, 'r')
    try {
      const buffer = Buffer.alloc(HEAD_BYTES)
      const text = buffer.toString('utf8', 0, readSync(fd, buffer, 0, HEAD_BYTES, 0))
      return JSON.parse(text.split('\n', 1)[0]).payload ?? {}
    } finally {
      closeSync(fd)
    }
  } catch {
    return {}
  }
}

/**
 * `codex exec` のような、人が向き合っていないセッションか。記録の 1 行目にある、起動のしかたで見分ける。
 * `codex exec` のサブエージェントの記録は、`source` がサブエージェントの情報になるので、`originator` も見る。
 */
export function isHeadless(transcriptPath) {
  const { source, originator } = readMeta(transcriptPath)
  return source === 'exec' || originator === 'codex_exec'
}

/** `/review` の手番か。レビューは子スレッドで動き、フックには子スレッドの会話記録が届く（`session_id` は元のセッションのもの） */
export const isReview = (transcriptPath) => readMeta(transcriptPath).source?.subagent === 'review'

/** `/review` の結果（JSON）を、画面に出るものに近い、全体の評価と指摘の題にする。決まった形でなければ、そのまま返す */
export function reviewMessage(text) {
  try {
    const { overall_explanation: overall, findings } = JSON.parse(text)
    const titles = (Array.isArray(findings) ? findings : []).filter((f) => typeof f?.title === 'string').map((f) => `- ${f.title}`)
    return [overall, ...titles].filter((v) => typeof v === 'string' && v.trim()).join('\n') || text
  } catch {
    return text ?? null
  }
}

/** 終わりを待っている `/review` の手番を書き残す。終わりを送るときに使う、フックの入力の項目と、手番が始まった時刻を残す */
function rememberReview(dir, { session_id, turn_id, transcript_path, cwd }, started_at) {
  if (!ID.test(turn_id ?? '')) return
  privateDir(dir)
  replaceFile(join(dir, `${turn_id}.json`), JSON.stringify({ session_id, turn_id, transcript_path, cwd, started_at }))
}

/** このセッションの `/review` を、もう待たない。止めたときの Interrupt の `turn_id` は入力のものと違うので、セッションで探す */
function forgetReviews(dir, sessionId) {
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return // まだ 1 つも書いていない
  }
  for (const name of names) {
    try {
      if (JSON.parse(readFileSync(join(dir, name), 'utf8')).session_id === sessionId) rmSync(join(dir, name), { force: true })
    } catch {
      // ほかのフックが消した、書きかけ
    }
  }
}

/**
 * 設定の `notify` で届いた手番の終わりを、Stop のフックの入力に直す。送らないものは null。
 * `notify` は、Stop が届くふつうの手番や、Codex が自分で使う手番（題を付ける、など）でも呼ばれる。
 * 入力のときに書き残した、終わりを待っている `/review` の手番だけを通す。
 * `thread-id` はレビュー用の子スレッドのものなので、手番の ID で元のセッションを引く
 */
export function notified(payload, { home }) {
  const turn = payload?.type === 'agent-turn-complete' ? payload['turn-id'] : null
  if (typeof turn !== 'string' || !ID.test(turn)) return null
  const path = join(reviewsDir(home), `${turn}.json`)
  let review
  try {
    review = JSON.parse(readFileSync(path, 'utf8'))
    // 消せたものだけが送る（同じ手番の終わりを、二重に送らない）
    unlinkSync(path)
  } catch {
    return null
  }
  return { ...review, hook_event_name: 'Stop', notified: true, last_assistant_message: reviewMessage(payload['last-assistant-message']) }
}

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
    const id = execFileSync('sqlite3', [...SQLITE_OPTIONS, join(home, db), sql], { encoding: 'utf8', timeout: within(2000), stdio: ['ignore', 'pipe', 'ignore'] }).trim()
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
  normalize,
  eventFor,
  waitingFor,
  outlives,
  messageFor,
  turnSeconds,
  url: sessionUrl,
  notified,
  subagentsOutliveTurn: true,
  // Codex は、この 2 つのフックを長くても 3 秒で打ち切る
  hurried: (input) => input.hook_event_name === 'Interrupt' || input.hook_event_name === 'SessionEnd',
  open(input, event, { home }, at = Date.now()) {
    // 会話記録を残さないセッションは、Codex が自分で使うもの（入力の候補を作る、など）。人が向き合っていない
    if (!input.transcript_path || isHeadless(input.transcript_path)) return false
    // `notify` で届いた終わりは、自分の手番を消してある。すぐあとに始まった、次の `/review` を消さない
    if (['prompt', 'stop', 'end'].includes(event) && !input.notified) forgetReviews(reviewsDir(home), input.session_id)
    if (event === 'prompt' && isReview(input.transcript_path)) rememberReview(reviewsDir(home), input, at)
    const dir = sessionsDir(home)
    // すぐ打ち切られるフックでは、プロセスを調べない（終わるセッションのものは要らず、止めた手番のものは書き残してある）
    if (event === 'end') {
      forget(dir, input.session_id)
      return { name: null }
    }
    if (codex.hurried(input) && touch(dir, input.session_id)) return { name: null }
    // 引数なしで起動した codex は、常駐の `codex app-server` にセッションを任せる。フックはその子として動くので、
    // 環境変数は、最初に常駐のプロセスを起動した端末のもの。プロセスも、セッションが終わっても生き続ける
    const process = findAncestor([codex.command])
    const daemon = process !== null && isDaemon(processArgs(process.pid))
    remember(dir, input.session_id, daemon ? null : process)
    return { name: null, detached: daemon }
  },
  aliveSessionIds: ({ home }) => aliveTrackedSessionIds(sessionsDir(home)),
}
