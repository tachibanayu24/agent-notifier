// 利用枠と、通知済みの記録を D1 に書く。

import type { Notification } from './notification.ts'
import { usageAlerts, withoutUnsent, type Alerted, type UsageAccount } from './usage.ts'

/** 読んでから書くまでのあいだに、ほかの POST が記録を書き換えていたときに、読み直してやり直す回数 */
const ATTEMPTS = 5

export interface Claimed {
  /** 利用枠の内容が変わったか */
  changed: boolean
  /** この POST が出す通知 */
  alerts: Notification[]
  before: Alerted
  alerted: Alerted
}

/**
 * 利用枠を保存し、出す通知を通知済みとして記録する。
 * 記録は、読んだときから変わっていないときだけ書く。同時に届いた POST のうち、書けたものだけが通知する。
 * 書けないままなら null
 */
export async function claimAlerts(db: D1Database, accounts: UsageAccount[], now: number): Promise<Claimed | null> {
  const json = JSON.stringify(accounts)
  for (let i = 0; i < ATTEMPTS; i++) {
    const current = await db.prepare('SELECT accounts, alerted FROM usage WHERE id = 1').first<{ accounts: string; alerted: string }>()
    const before = current ? (JSON.parse(current.alerted) as Alerted) : {}
    const { alerts, alerted } = usageAlerts(before, accounts, now)
    const changed = current?.accounts !== json
    // 内容が変わっていなければ書かない。D1 の書き込みを増やさないため。
    // 前に 1 台にも送れなかった通知があるときは、同じ内容でも、もう一度送る
    if (!changed && alerts.length === 0) return { changed, alerts, before, alerted }
    const written = await db
      .prepare(
        `INSERT INTO usage (id, accounts, alerted, updated_at) VALUES (1, ?1, ?2, ?3)
         ON CONFLICT(id) DO UPDATE SET accounts = excluded.accounts, alerted = excluded.alerted,
           updated_at = CASE WHEN usage.accounts = excluded.accounts THEN usage.updated_at ELSE excluded.updated_at END
         WHERE usage.alerted = ?4`,
      )
      .bind(json, JSON.stringify(alerted), now, current?.alerted ?? '{}')
      .run()
    if (written.meta.changes > 0) return { changed, alerts, before, alerted }
  }
  return null
}

/** 1 台にも送れなかった通知を、通知済みの記録から外す。次に数字が届いたときに、もう一度通知する */
export async function releaseUnsent(db: D1Database, claimed: Claimed, unsent: Notification[]): Promise<void> {
  if (unsent.length === 0) return
  for (let i = 0; i < ATTEMPTS; i++) {
    const row = await db.prepare('SELECT alerted FROM usage WHERE id = 1').first<{ alerted: string }>()
    if (!row) return
    const next = JSON.stringify(withoutUnsent(claimed.before, claimed.alerted, JSON.parse(row.alerted) as Alerted, unsent))
    if (next === row.alerted) return
    const written = await db.prepare('UPDATE usage SET alerted = ?1 WHERE id = 1 AND alerted = ?2').bind(next, row.alerted).run()
    if (written.meta.changes > 0) return
  }
  console.error('failed to release unsent usage alerts')
}
