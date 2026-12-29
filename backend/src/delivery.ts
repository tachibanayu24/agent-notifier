// 出来事の反映と同時に D1 に書いた知らせ（sessions.ts の Pending）を、送れるまで送る。

import { messageOf } from './messages.ts'
import { push, retrySoon, sleep, waitFor, type Delivery, type PushEnv } from './push.ts'
import { SENDING_MS, allPending, isPending, replacePending, type Pending, type Unsent } from './sessions.ts'

/** 応答を返したあとに続ける処理を渡す */
type Later = (work: Promise<unknown>) => void

/** D1 が失敗したあと、もう一度試すまでの長さ */
const D1_RETRY_MS = 10_000

const read = (pending: Pending) => JSON.parse(pending.json) as Unsent

/** 送った結果を記録する。1 台にでも送れたか、時間を空けても送れない失敗なら消す。一時的な失敗なら、見回りが送り直すまで残す */
async function record(env: PushEnv, pending: Pending, { sent, retry }: Delivery): Promise<void> {
  const failed = sent === 0 && retry.length > 0
  await replacePending(env.DB, pending, failed ? { ...read(pending), not_before: Date.now() + waitFor(retry) } : null)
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
  // 長く空けるように指定されたら、そのあいだは見回りにも送らせない
  const wait = waitFor(first.retry)
  const held = wait > SENDING_MS ? await replacePending(env.DB, pending, { ...read(pending), not_before: Date.now() + wait }) : pending
  if (!held) return
  // 待つあいだに次の出来事が届いたら（確認待ちに答えが出たなど）用済みになる
  const last = await retrySoon(env, messageOf(read(held).data), first, () => isPending(env.DB, held))
  await record(env, held, last)
}

/** ウィジェットに一覧を取り直させる。失われても、ウィジェットは 15 分ごとに取り直すので、D1 には残さない */
export async function refreshWidgets(env: PushEnv, data: Record<string, string>, later: Later): Promise<number> {
  const message = { ...messageOf(data), collapsible: true }
  const first = await push(env, message).catch((): Delivery => ({ sent: 0, retry: [] }))
  if (first.retry.length > 0) later(retrySoon(env, message, first, async () => true))
  return first.sent
}

/** 送れたと分かっていない知らせを送る。Cron Trigger から呼ばれる */
export async function deliverPending(env: PushEnv): Promise<void> {
  for (const pending of await allPending(env.DB)) {
    const unsent = read(pending)
    if (Date.now() < unsent.not_before) continue
    try {
      // 前の見回りが長引いて重なったときに、同じ知らせを 2 回送らないように、送る前に時刻を先へ動かす。
      // 前の知らせを送っているあいだに用済みになっていたら、動かせないので送らない
      const claimed = await replacePending(env.DB, pending, { ...unsent, not_before: Date.now() + SENDING_MS })
      if (claimed) await record(env, claimed, await push(env, messageOf(unsent.data)))
    } catch {
      // 残っているので、次の見回りで送る
      console.error('failed to deliver a pending message')
    }
  }
}
