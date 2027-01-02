// 端末へ送る FCM の data メッセージを組み立てる。

import { sessionFields, type SessionIdentity, type State } from './events.ts'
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

/** もとになった出来事。`id` で、端末が同じ出来事の再配信を見分ける。`at` は起きた時刻（ミリ秒） */
interface Origin {
  id: string
  at: number
  seq?: number
}

/** 通知として出させる data */
export const notifyData = (notification: Notification, { id, at, seq }: Origin): Record<string, string> => ({
  type: 'notify',
  ...notification,
  at: String(at),
  event_id: id,
  ...(seq ? { seq: String(seq) } : {}),
})

/**
 * 状態を伝えず、一覧を取り直させるだけの data。
 * 時刻を付けると、端末がそのセッションの出来事として覚え、まだ届いていない通知を古いものとして捨てる
 */
export const refreshData = (session: SessionIdentity): Record<string, string> => ({ type: 'sync', ...sessionFields(session), state: 'unchanged' })

/** セッションの状態を伝える data */
export const syncData = (session: SessionIdentity, state: State | 'ended', { id, at, seq }: Origin): Record<string, string> => ({
  type: 'sync',
  ...sessionFields(session),
  state,
  at: String(at),
  event_id: id,
  ...(seq ? { seq: String(seq) } : {}),
})

/** 通知は、寝ている端末も起こす優先度で送る */
export const messageOf = (data: Record<string, string>): Message => ({ data, priority: data.type === 'notify' ? 'high' : 'normal' })
