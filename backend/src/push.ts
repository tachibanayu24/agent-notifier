// 登録されている端末へ FCM で送る。

import { FcmInvalidTokenError, FcmRetryableError, sendFcm, type FcmEnv } from './fcm.ts'
import type { Message } from './messages.ts'
import type { Notification } from './notification.ts'

export type PushEnv = FcmEnv & { DB: D1Database }

export interface Delivery {
  /** 届けられた台数 */
  sent: number
  /** 一時的な失敗で送れなかった端末と、送り直すまでに空ける長さ（ミリ秒） */
  retry: { token: string; afterMs: number }[]
}

/** 応答を返したあとに待って送り直すのは、これより短く空ければよいものだけ。Workers が処理を続けられるのは、応答のあと 30 秒まで */
const SOON_MS = 15_000

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** 登録されている全端末へ送る */
export async function push(env: PushEnv, message: Message): Promise<Delivery> {
  const rows = await env.DB.prepare('SELECT fcm_token FROM devices').all<{ fcm_token: string }>()
  return pushTo(env, (rows.results ?? []).map((r) => r.fcm_token), message)
}

/** 指定した端末へ送る。FCM が無効と答えたトークンは消す */
async function pushTo(env: PushEnv, tokens: string[], message: Message): Promise<Delivery> {
  const results = await Promise.allSettled(tokens.map((token) => sendFcm(env, token, message)))
  const invalid: string[] = []
  const delivery: Delivery = { sent: 0, retry: [] }
  for (const [i, r] of results.entries()) {
    if (r.status === 'fulfilled') {
      delivery.sent++
      continue
    }
    if (r.reason instanceof FcmInvalidTokenError) {
      invalid.push(r.reason.token)
      continue
    }
    if (r.reason instanceof FcmRetryableError) delivery.retry.push({ token: tokens[i]!, afterMs: r.reason.afterMs })
    console.error(r.reason instanceof Error ? r.reason.message : 'FCM send failed')
  }
  if (invalid.length > 0) {
    await env.DB.prepare(`DELETE FROM devices WHERE fcm_token IN (${invalid.map(() => '?').join(',')})`)
      .bind(...invalid)
      .run()
      // 消せなくても、次に送ったときにまた無効と分かる。送れた分まで失敗にしない
      .catch(() => console.error('failed to delete invalid devices'))
  }
  return delivery
}

/**
 * 一時的な失敗で送れなかった端末へ、間を空けて 1 回だけ送り直す。長く空ける必要がある端末は `retry` に残る。
 * `needed` は送り直す直前に呼び、false なら、待つあいだに用済みになったものとして送らない
 */
export async function retrySoon(env: PushEnv, message: Message, first: Delivery, needed: () => Promise<boolean>): Promise<Delivery> {
  const soon = first.retry.filter((r) => r.afterMs <= SOON_MS)
  if (soon.length === 0) return first
  await sleep(waitFor(soon))
  if (!(await needed())) return { sent: first.sent, retry: [] }
  const second = await pushTo(env, soon.map((r) => r.token), message)
  return { sent: first.sent + second.sent, retry: [...first.retry.filter((r) => r.afterMs > SOON_MS), ...second.retry] }
}

/** どの端末へ送り直してもよくなるまでの長さ（ミリ秒） */
export const waitFor = (retry: Delivery['retry']): number => Math.max(0, ...retry.map((r) => r.afterMs))

/** 通知として出す。寝ている端末も起こす。返り値は届けられた台数 */
export const notify = async (env: PushEnv, notification: Notification): Promise<number> =>
  (await push(env, { data: { type: 'notify', ...notification }, priority: 'high' })).sent
