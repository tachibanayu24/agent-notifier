// 利用枠と、通知済みの記録を D1 に書く。

import { notificationOrder, pendingAlert, retryFor } from './delivery.ts'
import { messageOf } from './messages.ts'
import { push, type PushEnv } from './push.ts'
import { SENDING_MS } from './sessions.ts'
import { hasReset, lastDelivered, latestUsage, readAlerted, usageAlerts, usageBody, withoutUnsent, type Alerted, type UsageAccount } from './usage.ts'

/** 読んでから書くまでのあいだに、ほかの POST が記録を書き換えていたときに、読み直してやり直す回数 */
const ATTEMPTS = 5

export interface Claimed {
  /** 利用枠の内容が変わったか */
  changed: boolean
  /** この処理が通知する枠 */
  keys: string[]
  before: Alerted
  alerted: Alerted
}

async function readUsage(db: D1Database) {
  const row = await db.prepare('SELECT accounts, alerted FROM usage WHERE id = 1').first<{ accounts: string; alerted: string }>()
  if (!row) return null
  const accounts = JSON.parse(row.accounts) as UsageAccount[]
  return { row, accounts, alerted: readAlerted(row.alerted, accounts) }
}

/**
 * 利用枠を保存し、出す通知を通知済みとして記録する。
 * 記録は、読んだときから変わっていないときだけ書く。同時に届いた POST のうち、書けたものだけが通知する。
 * 書けないままなら null
 */
export async function claimAlerts(db: D1Database, accounts: UsageAccount[], now: number): Promise<Claimed | null> {
  for (let i = 0; i < ATTEMPTS; i++) {
    const current = await readUsage(db)
    const latest = latestUsage(current?.accounts ?? [], accounts, now)
    const json = JSON.stringify(latest)
    const before = current?.alerted ?? {}
    const { alerts, alerted } = usageAlerts(before, latest, now)
    const order = alerts.length ? await notificationOrder(db, now) : null
    const keys = alerts.map((alert) => {
      const key = alert.session_id.slice('usage:'.length)
      alerted[key]!.unsent = { ...pendingAlert({ ...alert, ...order, event_id: crypto.randomUUID() }, now), previous: lastDelivered(before[key]) }
      return key
    })
    const changed = current?.row.accounts !== json
    const next = JSON.stringify(alerted)
    // 利用枠が同じでも、通知済みのキーを移行したときは記録だけを書き換える
    if (!changed && current?.row.alerted === next) return { changed, keys, before, alerted }
    const written = await db
      .prepare(
        `INSERT INTO usage (id, accounts, alerted, updated_at) VALUES (1, ?1, ?2, ?3)
         ON CONFLICT(id) DO UPDATE SET accounts = excluded.accounts, alerted = excluded.alerted,
           updated_at = CASE WHEN usage.accounts = excluded.accounts THEN usage.updated_at ELSE excluded.updated_at END
         WHERE usage.alerted = ?4 AND usage.accounts = ?5`,
      )
      .bind(json, next, now, current?.row.alerted ?? '{}', current?.row.accounts ?? null)
      .run()
    if (written.meta.changes > 0) return { changed, keys, before, alerted }
  }
  return null
}

const save = async (db: D1Database, before: string, next: Alerted) => {
  const written = await db.prepare('UPDATE usage SET alerted = ?1 WHERE id = 1 AND alerted = ?2').bind(JSON.stringify(next), before).run()
  return written.meta.changes > 0
}

/** 送っているあいだに、次のしきい値や新しい枠に進んだ記録には触らない */
export async function deliverAlerts(env: PushEnv, claimed: Claimed): Promise<number> {
  if (claimed.keys.length === 0) return 0
  const results = await Promise.all(claimed.keys.map(async (key) => {
    const pending = claimed.alerted[key]!.unsent!
    const result = await push(env, messageOf(pending.data), pending.devices).catch(() => null)
    return { key, pending, result }
  }))
  const notified = results.filter(({ result }) => result && result.sent > 0).length
  // 初回から一度も届かず再送先もなくなったら、次に数字が届いたときに送り直す
  const failed = results.filter(({ pending, result }) => !pending.delivered && result?.sent === 0 && !result.retry.length)
  for (let i = 0; i < ATTEMPTS; i++) {
    const row = await env.DB.prepare('SELECT alerted FROM usage WHERE id = 1').first<{ alerted: string }>()
    if (!row) break
    const next = withoutUnsent(claimed.before, claimed.alerted, JSON.parse(row.alerted), failed.map(({ pending }) => pending.data))
    for (const { key, pending, result } of results) {
      if (!result || JSON.stringify(next[key]?.unsent) !== JSON.stringify(pending)) continue
      const retry = retryFor(pending, result)
      if (retry) {
        if (result.sent > 0) retry.delivered = true
        next[key]!.unsent = retry
      } else delete next[key]!.unsent
    }
    if (JSON.stringify(next) === row.alerted || await save(env.DB, row.alerted, next)) return notified
  }
  console.error('failed to record usage alerts')
  return notified
}

/** 見回りが重なっても、送り直せる時刻を先へ動かせたものだけが送る */
export async function retryAlerts(env: PushEnv, now: number): Promise<void> {
  const current = await readUsage(env.DB)
  if (!current) return
  const { row, alerted } = current
  const before: Alerted = {}
  const keys: string[] = []
  for (const [key, entry] of Object.entries(alerted)) {
    if (!entry.unsent || entry.unsent.not_before > now) continue
    if (hasReset(entry.resets_at, now)) {
      delete alerted[key]
      continue
    }
    entry.unsent.not_before = now + SENDING_MS
    entry.unsent.data.body = usageBody(entry, now)
    if (entry.unsent.previous) before[key] = entry.unsent.previous
    keys.push(key)
  }
  if (JSON.stringify(alerted) !== row.alerted && await save(env.DB, row.alerted, alerted)) {
    await deliverAlerts(env, { changed: false, keys, before, alerted })
  }
}
