// フックから届く出来事を、セッションの状態と通知に直す。副作用を持たない。

import { notificationKey, type Notification } from './notification.ts'

export const EVENTS = ['start', 'prompt', 'wait', 'resume', 'stop', 'fail', 'end'] as const
export type EventName = (typeof EVENTS)[number]
export type State = 'working' | 'waiting' | 'idle'

export interface HookEvent {
  /** 出来事ごとの ID。送り直しでは同じ値が届く。送らない古いフックでは null */
  id: string | null
  machine: string
  /** そのマシンを表す色（`#rrggbb`）。一覧で、マシンの名前のラベルに使う。フックの設定に無ければ null */
  machine_color: string | null
  /** セッションを動かしているエージェント（`claude`、`codex` など）。フックの agents/ にある `id`。分からなければ null */
  agent: string | null
  session_id: string
  event: EventName
  /** 出来事がフックの側で起きた時刻（ミリ秒）。届いた順ではなく、この順で反映する。送られなければ null */
  at: number | null
  /** 同じミリ秒に起きた出来事の順序 */
  seq?: number
  /** 生きているセッションの一覧を取り始めた時刻（ミリ秒） */
  alive_at?: number
  cwd: string
  workspace: string | null
  name: string | null
  /** スマホでこのセッションを開く URL。開ける先が無ければ null */
  url: string | null
  message: string | null
  /** 本人の最後の入力からの秒数。分からなければ null */
  turn_seconds: number | null
  /**
   * そのマシンで生きているセッションの ID を、エージェントごとに分けたもの。
   * 一覧のあるエージェントの行だけを、一覧と突き合わせて消す。一覧が分からないエージェントは入れない
   */
  alive: Record<string, string[]> | null
  /** 不正な一覧を除外したときは、エージェントが分からない行を照合できない */
  alive_incomplete?: boolean
}

/** これより短い手番は、端末の前で見ているはずなので知らせない */
export const MIN_TURN_SECONDS = 60
export const BODY_LIMIT = 300

/** 項目ごとの長さの上限。FCM の data は全体で 4096 バイトまでなので、題と本文に入る項目を短く抑える */
const LIMITS = { id: 64, machine: 80, session_id: 200, cwd: 1000, workspace: 120, name: 120, url: 500, message: 4000 }
/** 1 つのエージェントについて受け取る、生きているセッションの数の上限 */
const MAX_ALIVE = 1000

/** 文字列でない、空、長すぎるものは null */
const text = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.length > 0 && value.length <= max ? value : null

/** 出来事の ID。端末が改行区切りで覚えるので、英数字、`_`、`-` だけを受け取る。ほかは、ID の無い出来事として扱う */
function eventId(value: unknown): string | null {
  const id = text(value, LIMITS.id)
  return id !== null && /^[\w-]+$/.test(id) ? id : null
}

/**
 * セッションの ID。フックと同じく、英数字、`_`、`-` だけを通す。
 * 端末は、通知のまとまりを `machine:`、`usage:`、`help:`、`note:` で始まる値でも表すので、`:` の入った ID は、ほかの通知と取り違える
 */
const sessionId = (value: unknown): string | null => {
  const id = text(value, LIMITS.session_id)
  return id !== null && /^[\w-]+$/.test(id) ? id : null
}

/** 長すぎるものは切って受け取る文字列 */
const cutText = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.length > 0 ? clip(value, max) : null

const cutMessage = (value: unknown): string | null =>
  typeof value === 'string' ? cutText(value.trimStart(), LIMITS.message) : null

/** 長さを `max` 文字までにする。絵文字の途中で切ると、FCM に送れない文字列になる */
export const clip = (value: string, max: number): string => value.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')

/** エージェントの名前。ここでは一覧を持たず、形だけを見る。エージェントを足すときにバックエンドを変えずに済ませるため */
const agentId = (value: unknown): string | null =>
  typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(value) ? value : null

/** マシンを表す色。`#rrggbb` だけを通し、小文字にそろえる */
const color = (value: unknown): string | null =>
  typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : null

/** 端末で開かせる URL。https だけを通す。FCM の上限に収まる長さか分かるように、ASCII の文字だけにする */
const httpsUrl = (value: unknown): string | null => {
  const url = text(value, LIMITS.url)
  // URL が https:///x のパスをホストに補正する前に除外する
  if (!url || !/^https:\/\/(?!\/)[\x21-\x7e]+$/.test(url) || url.includes('\\')) return null
  try {
    return new URL(url).hostname ? url : null
  } catch {
    return null
  }
}

/**
 * 生きているセッションの一覧。行を消すのに使うので、形のおかしい一覧は、分かる分だけを使わずに丸ごと捨てる。
 * どのエージェントの一覧も使えなければ null
 */
function parseAlive(value: unknown): Pick<HookEvent, 'alive' | 'alive_incomplete'> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { alive: null }
  const alive: Record<string, string[]> = {}
  const lists = Object.entries(value)
  for (const [agent, ids] of lists) {
    if (agentId(agent) === null || !Array.isArray(ids) || ids.length > MAX_ALIVE) continue
    if (ids.every((id): id is string => sessionId(id) !== null)) alive[agent] = ids
  }
  const kept = Object.keys(alive).length
  if (kept === 0) return { alive: null }
  return kept < lists.length ? { alive, alive_incomplete: true } : { alive }
}

export const machineName = (value: unknown) => text(value, LIMITS.machine)

// 小さな時計のずれは許す。大きく進んだ時刻を残すと、時計を直したあとの出来事まで古いものとして捨ててしまう
const CLOCK_SKEW_MS = 60_000

export const isTooFarAhead = (at: number | null | undefined, now: number) =>
  at != null && at > now + CLOCK_SKEW_MS

export const hasFutureTime = (event: HookEvent, now: number) =>
  isTooFarAhead(event.at, now) || isTooFarAhead(event.alive_at, now)

export function parseEvent(body: unknown): HookEvent | null {
  if (typeof body !== 'object' || body === null) return null
  const b = body as Record<string, unknown>
  // 古いフックが省いたマシンは、名前の分かるマシンと同じ行にしない
  const machine = b.machine == null ? '' : machineName(b.machine)
  const session_id = sessionId(b.session_id)
  const cwd = cutText(b.cwd, LIMITS.cwd)
  const event = EVENTS.find((e) => e === b.event)
  if (machine === null || !session_id || !cwd || !event) return null
  return {
    id: eventId(b.id),
    machine,
    machine_color: color(b.machine_color),
    agent: agentId(b.agent),
    session_id,
    event,
    at: typeof b.at === 'number' && Number.isFinite(b.at) && b.at > 0 ? Math.round(b.at) : null,
    ...(typeof b.seq === 'number' && Number.isSafeInteger(b.seq) && b.seq > 0 ? { seq: b.seq } : {}),
    ...(typeof b.alive_at === 'number' && Number.isSafeInteger(b.alive_at) && b.alive_at > 0 ? { alive_at: b.alive_at } : {}),
    cwd,
    workspace: cutText(b.workspace, LIMITS.workspace),
    name: cutText(b.name, LIMITS.name),
    url: httpsUrl(b.url),
    message: cutMessage(b.message),
    turn_seconds: typeof b.turn_seconds === 'number' && Number.isFinite(b.turn_seconds) ? b.turn_seconds : null,
    ...parseAlive(b.alive),
  }
}

/** 出来事のあとの状態。null はセッションが無くなったことを表す。 */
export function stateAfter(event: EventName): State | null {
  switch (event) {
    case 'start':
      // 始まったばかりのセッションは入力を待っている。手番の途中で落ちたものを再開したときも同じ
      return 'idle'
    case 'prompt':
    case 'resume':
      return 'working'
    case 'wait':
      return 'waiting'
    case 'stop':
    case 'fail':
      return 'idle'
    case 'end':
      return null
  }
}

function cut(message: string | null): string {
  const flat = (message ?? '').split(/\s+/).filter(Boolean).join(' ')
  return flat.length > BODY_LIMIT ? clip(flat, BODY_LIMIT - 1) + '…' : flat
}

interface Place {
  machine: string
  cwd: string
  workspace: string | null
}

/** 題に付ける目印。対応が要るものには絵文字を付けて、数の多い DONE の中で見分けられるようにする */
const LABELS = { done: '[DONE]', wait: '✋ [WAIT]', fail: '⚠️ [FAIL]', help: '🆘 [HELP]', note: '📣 [NOTE]' }

function titleFor(label: keyof typeof LABELS, place: Place, machineCount: number): string {
  const name = place.workspace?.trim() ? place.workspace : place.cwd.split('/').filter(Boolean).pop() ?? place.cwd
  const machine = machineCount > 1 && place.machine ? ` · ${place.machine}` : ''
  return `${LABELS[label]} ${clip(name, LIMITS.workspace)}${machine}`
}

// 古いアプリも読む session_id は変えず、通知とそれを消す知らせに同じ送信元を付ける
export type SessionIdentity = Pick<HookEvent, 'machine' | 'agent' | 'session_id'>

export const sessionFields = ({ machine, agent, session_id }: SessionIdentity) => ({
  machine, session_id, ...(agent ? { agent } : {}),
})

export function notificationFor(e: HookEvent, machineCount: number): Notification | null {
  let label: 'done' | 'wait' | 'fail'
  if (e.event === 'stop') {
    if (e.turn_seconds !== null && e.turn_seconds < MIN_TURN_SECONDS) return null
    label = 'done'
  } else if (e.event === 'wait' || e.event === 'fail') {
    label = e.event
  } else {
    return null
  }
  return {
    // 失敗で止まった手番は、本人が見るまで進まないので、対応が要るものとして出す
    kind: label === 'done' ? 'done' : 'wait',
    title: titleFor(label, e, machineCount),
    body: cut(e.message) || LABELS[label].replace(/^.*\[|\]$/g, ''),
    url: e.url ?? '',
    ...sessionFields(e),
  }
}

/**
 * LLM が自分から送る通知の種類。`help` は本人を呼ぶ（本人の操作が要る）、`note` は知らせる（本人の操作は要らない）。
 * どちらも `POST /v1/<種類>` で受け取る
 */
export const CALLS = ['help', 'note'] as const
export type CallName = (typeof CALLS)[number]

/** LLM が、本人を呼ぶか、本人に知らせるために、自分から送るもの。セッションの状態は変えない */
export interface CallRequest {
  machine: string
  /** 呼んだエージェント。エージェントの外から呼んだときは null */
  agent: string | null
  cwd: string
  workspace: string | null
  /** 呼んだセッションの ID。セッションの外から呼んだときは null */
  session_id: string | null
  url: string | null
  /** 呼んだ理由、または知らせる内容 */
  message: string
}

export function parseCall(body: unknown): CallRequest | null {
  if (typeof body !== 'object' || body === null) return null
  const b = body as Record<string, unknown>
  const machine = machineName(b.machine)
  const cwd = cutText(b.cwd, LIMITS.cwd)
  const message = cutMessage(b.message)
  if (!machine || !cwd || !message) return null
  return {
    machine,
    agent: agentId(b.agent),
    cwd,
    message,
    workspace: cutText(b.workspace, LIMITS.workspace),
    session_id: sessionId(b.session_id),
    url: httpsUrl(b.url),
  }
}

/** 呼び出しをまとめる単位に、そのまま使うディレクトリの長さの上限 */
const PLACE_LIMIT = 200

/** 呼び出しをまとめる単位に使う、場所の名前。長いディレクトリは、全体のハッシュ（FNV-1a）を付けて切る */
function placeOf(cwd: string): string {
  if (cwd.length <= PLACE_LIMIT) return cwd
  let hash = 0x811c9dc5
  for (let i = 0; i < cwd.length; i++) hash = Math.imul(hash ^ cwd.charCodeAt(i), 0x01000193)
  return `${clip(cwd, PLACE_LIMIT)}#${(hash >>> 0).toString(16)}`
}

/**
 * 呼び出しは、セッションごとに 1 つにまとめ、新しいもので上書きする。
 * 知らせは、1 つずつ別の内容なので、`id`（知らせごとに違う値）でまとまりを分け、互いにも、同じセッションのほかの通知にも上書きさせない。
 * 知らせの `kind` は `wait` にして、呼び出しより控えめに出す。まとまりがセッションの ID ではないので、端末は、手番が終わっても消さない
 */
export function callNotification(call: CallName, c: CallRequest, machineCount: number, id: string): Notification {
  return {
    kind: call === 'help' ? 'help' : 'wait',
    title: titleFor(call, c, machineCount),
    body: cut(c.message),
    url: c.url ?? '',
    session_id: call === 'help' ? (c.session_id ?? `help:${notificationKey(c.machine, placeOf(c.cwd))}`) : `note:${id}`,
    ...(call === 'help' && c.session_id ? { machine: c.machine } : {}),
    ...(c.agent === null ? {} : { agent: c.agent }),
  }
}

const ORDER: Record<string, number> = { waiting: 0, working: 1, idle: 2 }

export function orderSessions<T extends { state: string; since: number }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => (ORDER[a.state] ?? 9) - (ORDER[b.state] ?? 9) || b.since - a.since)
}
