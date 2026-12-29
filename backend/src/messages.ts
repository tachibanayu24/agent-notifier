// 出来事を反映した結果から、端末へ送る FCM の data メッセージを組み立てる。

import type { HookEvent, State } from './events.ts'
import type { Notification } from './notification.ts'

export interface Message {
  data: Record<string, string>
  /** high は寝ている端末も起こす。通知を出さない知らせは normal */
  priority: 'high' | 'normal'
  /**
   * 端末に届く前に次の知らせができたら、新しいほうだけを届ければよいか。ウィジェットに一覧を取り直させるだけの知らせで true。
   * 端末に出ている通知を消す知らせは、失われると通知が残るので、まとめない
   */
  collapsible?: boolean
}

/** FCM の data は、キーと値を合わせて 4096 バイトまで。少し余裕を見る */
const DATA_LIMIT = 4000
/** 1 通に入れる、消えたセッションの ID の大きさ（バイト） */
const ENDED_LIMIT = 1200

const encoder = new TextEncoder()
const size = (text: string): number => encoder.encode(text).length
export const dataSize = (data: Record<string, string>): number =>
  Object.entries(data).reduce((sum, [key, value]) => sum + size(key) + size(value), 0)

/** ID を、カンマ区切りで `limit` バイトに収まるかたまりに分ける */
export function joinWithin(ids: string[], limit: number): string[] {
  const joined: string[] = []
  for (const id of ids) {
    const last = joined[joined.length - 1]
    if (last !== undefined && size(last) + 1 + size(id) <= limit) joined[joined.length - 1] = `${last},${id}`
    else joined.push(id)
  }
  return joined
}

/**
 * 1 つの出来事について端末へ送るメッセージ。先頭が、その出来事の通知か、状態が変わった知らせ。
 * 一覧から消えたセッション（`ended`）は、端末がそれらの確認待ちの通知を消すのに使う。
 * 先頭のメッセージに収まらない分は、`state` が `unchanged` の知らせに分ける。
 */
export function messagesFor(
  event: Pick<HookEvent, 'session_id' | 'at'>,
  result: { state: State | null; applied: boolean; changed: boolean; clearsNotice: boolean; ended: string[] },
  notification: Notification | null,
  now: number,
): Message[] {
  const at = String(event.at ?? now)
  const sync = (state: string, ended?: string): Message => ({
    data: { type: 'sync', session_id: event.session_id, state, at, ...(ended ? { ended } : {}) },
    priority: 'normal',
    // 消えたセッションは、このあとで先頭のメッセージに載せることがある
    ...(ended || result.clearsNotice || result.ended.length > 0 ? {} : { collapsible: true }),
  })
  const first: Message | null = notification
    ? { data: { type: 'notify', ...notification, at }, priority: 'high' }
    : result.changed
      ? sync(result.applied ? (result.state ?? 'ended') : 'unchanged')
      : null
  const rest = joinWithin(result.ended, ENDED_LIMIT)
  if (first && rest[0] !== undefined && dataSize(first.data) + size('ended') + size(rest[0]) <= DATA_LIMIT) {
    first.data.ended = rest.shift() as string
  }
  return [...(first ? [first] : []), ...rest.map((ended) => sync('unchanged', ended))]
}
