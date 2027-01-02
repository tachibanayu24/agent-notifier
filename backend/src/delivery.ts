// 出来事の反映と同時に D1 に書いた知らせ（sessions.ts の Pending）を、送れるまで送る。

import { sessionFields } from './events.ts'
import type { Notification } from './notification.ts'
import { messageOf } from './messages.ts'
import { push, retrySoon, sleep, waitFor, type Delivery, type PushEnv } from './push.ts'
import { SENDING_MS, allPending, isPending, replacePending, type Pending, type Unsent } from './sessions.ts'

/** 応答を返したあとに続ける処理を渡す */
type Later = (work: Promise<unknown>) => void

/** D1 が失敗したあと、もう一度試すまでの長さ */
const D1_RETRY_MS = 10_000

function read(pending: Pending): Unsent {
  const unsent = JSON.parse(pending.json) as Unsent
  // 移行前の通知にはマシンが無い。終了記録には送信元が残っていないので旧形式のまま送る
  if (pending.table === 'sessions' && unsent.data.machine === undefined) {
    unsent.data = { ...unsent.data, ...sessionFields(pending) }
  }
  return unsent
}

/** 呼び出しと利用枠にはフックの時刻が無いので、バックエンドで順序を決める。再送には最初に決めた値を使う */
export async function notificationOrder(db: D1Database, now: number) {
  const order = await db.prepare(
    `UPDATE notification_clock SET at = MAX(at, ?1), seq = CASE WHEN at >= ?1 THEN seq + 1 ELSE 1 END
     WHERE id = 1 RETURNING at, seq`,
  ).bind(now).first<{ at: number; seq: number }>()
  if (!order) throw new Error('missing notification clock')
  return { at: String(order.at), seq: String(order.seq) }
}

/** 利用枠とハートビートの通知も、処理が途中で止まったら見回りで送れるように、送る前に残す */
export function pendingAlert(notification: Notification, now: number) {
  return { data: { type: 'notify', ...notification }, not_before: now + SENDING_MS }
}

export type PendingAlert = Unsent & ReturnType<typeof pendingAlert>

/** 送れた端末と、時間を空けても送れない端末を外し、一時的に送れなかった端末だけを残す */
export function retryFor<T extends Unsent>(unsent: T, { retry }: Delivery, hold = 0): T | null {
  if (retry.length === 0) return null
  return { ...unsent, devices: retry.map((r) => r.id), not_before: Date.now() + Math.max(hold, waitFor(retry)) }
}

async function record(env: PushEnv, pending: Pending, result: Delivery): Promise<void> {
  await replacePending(env.DB, pending, retryFor(read(pending), result))
}

/**
 * 知らせを送る。返り値は、すぐに届けられた台数。
 * 一時的な失敗で送れなかった端末へは、`later` に渡した処理で 1 回だけ送り直す。それでも送れなければ、見回りが送り直す
 */
export async function deliver(env: PushEnv, pending: Pending, later: Later): Promise<number> {
  const message = messageOf(read(pending).data)
  let first: Delivery
  try {
    first = await push(env, message)
  } catch {
    // 端末の一覧を読めなかった
    later(sleep(D1_RETRY_MS).then(async () => ((await isPending(env.DB, pending)) ? record(env, pending, await push(env, message)) : undefined)))
    return 0
  }
  if (first.retry.length === 0) later(record(env, pending, first))
  else later(redeliver(env, pending, first))
  return first.sent
}

async function redeliver(env: PushEnv, pending: Pending, first: Delivery): Promise<void> {
  // 待つあいだに処理が打ち切られても、送れた端末には見回りで送り直さない
  const held = await replacePending(env.DB, pending, retryFor(read(pending), first, SENDING_MS))
  if (!held) return
  // 待つあいだに次の出来事が届いたら（確認待ちに答えが出たなど）用済みになる
  const last = await retrySoon(env, messageOf(read(held).data), first, () => isPending(env.DB, held))
  if (last !== first) await record(env, held, last)
}

/** ウィジェットに一覧を取り直させる。失われても、ウィジェットは 15 分ごとに取り直すので、D1 には残さない */
export async function refreshWidgets(env: PushEnv, data: Record<string, string>, later: Later): Promise<number> {
  const message = { ...messageOf(data), collapsible: true }
  const first = await push(env, message).catch((): Delivery => ({ sent: 0, retry: [] }))
  if (first.retry.length > 0) later(retrySoon(env, message, first, async () => true))
  return first.sent
}

/** 送れたと分かっていない知らせを送る。Cron Trigger から呼ばれる */
export async function deliverPending(env: PushEnv, since: number): Promise<void> {
  for (const pending of await allPending(env.DB, since)) {
    const unsent = read(pending)
    if (Date.now() < unsent.not_before) continue
    try {
      // 前の見回りが長引いて重なったときに、同じ知らせを 2 回送らないように、送る前に時刻を先へ動かす。
      // 前の知らせを送っているあいだに用済みになっていたら、動かせないので送らない
      const claimed = await replacePending(env.DB, pending, { ...unsent, not_before: Date.now() + SENDING_MS })
      if (claimed) await record(env, claimed, await push(env, messageOf(unsent.data), unsent.devices))
    } catch {
      // 残っているので、次の見回りで送る
      console.error('failed to deliver a pending message')
    }
  }
}
