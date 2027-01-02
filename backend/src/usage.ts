// 契約ごとの利用枠。PC が集めたものを受け取り、ウィジェットへそのまま渡す。残りが少なくなったら通知に直す。副作用を持たない。

import type { PendingAlert } from './delivery.ts'
import { clip, isTooFarAhead } from './events.ts'
import { notificationKey, span, type Notification } from './notification.ts'

export interface UsageWindow {
  /** 枠の長さ。`5h`、`7d` など */
  label: string
  /** 枠の対象（モデルの名前など）。全体の枠なら null */
  scope: string | null
  /** 使った割合。100 を超えることがある */
  used: number
  /** 枠がリセットされる時刻（ミリ秒）。分からなければ null */
  resets_at: number | null
}

export interface UsageAccount {
  name: string
  plan: string | null
  windows: UsageWindow[]
  extras: { label: string; value: string }[]
  /** 数字をそのまま信じてはいけない事情（止められている、取り直せない、など）。無ければ項目ごと省く */
  notice?: string
  /** 数字を取った時刻（ミリ秒）。分からなければ項目ごと省く */
  updated_at?: number
}

const MAX_ACCOUNTS = 12
const MAX_ITEMS = 12

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? clip(value, 80) : null
const number = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null
const list = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter((v): v is Record<string, unknown> => typeof v === 'object' && v !== null) : []

function parseWindow(raw: Record<string, unknown>): UsageWindow | null {
  const label = text(raw.label)
  const used = number(raw.used)
  if (!label || used === null) return null
  const resetsAt = number(raw.resets_at)
  return { label, scope: text(raw.scope), used: Math.max(0, used), resets_at: resetsAt === null ? null : Math.round(resetsAt) }
}

/** 届いた本文を、保存する形にそろえる。項目の順を固定するので、同じ内容は同じ JSON になる。 */
export function parseUsage(body: unknown): UsageAccount[] | null {
  if (typeof body !== 'object' || body === null) return null
  const raws = (body as Record<string, unknown>).accounts
  if (!Array.isArray(raws)) return null
  const accounts: UsageAccount[] = []
  for (const raw of list(raws).slice(0, MAX_ACCOUNTS)) {
    const name = text(raw.name)
    if (!name) continue
    const notice = text(raw.notice)
    const updatedAt = number(raw.updated_at)
    accounts.push({
      name,
      plan: text(raw.plan),
      windows: list(raw.windows)
        .map(parseWindow)
        .filter((w): w is UsageWindow => w !== null)
        .slice(0, MAX_ITEMS),
      extras: list(raw.extras)
        .map((e) => ({ label: text(e.label), value: text(e.value) }))
        .filter((e): e is { label: string; value: string } => e.label !== null && e.value !== null)
        .slice(0, MAX_ITEMS),
      ...(notice === null ? {} : { notice }),
      ...(updatedAt === null ? {} : { updated_at: Math.round(updatedAt) }),
    })
  }
  return accounts
}

/** 古い数字が遅れて届いても、同じ POST に含まれるほかの契約の新しい数字は反映する */
export function latestUsage(saved: UsageAccount[], accounts: UsageAccount[], now: number): UsageAccount[] {
  return accounts.map((account) => {
    const old = saved.find((a) => a.name === account.name)
    if (old?.updated_at === undefined || account.updated_at === undefined || isTooFarAhead(old.updated_at, now)) return account
    return account.updated_at < old.updated_at ? old : account
  })
}

/** 使った割合がこれらのしきい値に届いたら通知する。残りが少ないときと、使い切ったとき */
const EXHAUSTED = 100
export const ALERT_AT = [90, EXHAUSTED]

export function hasReset(resetsAt: number | null, now: number): boolean {
  return resetsAt !== null && resetsAt <= now
}

/** リセットの時刻がこれより先へ動いたら、枠がリセットされたとみなす。同じ枠でも、取り方によって数分ずれるため */
const SAME_WINDOW_MS = 10 * 60_000

type Threshold = { level: number; resets_at: number | null }

/** 再送先がなくなったときに、最後に 1 台以上に届いたしきい値を残す */
type PendingUsage = PendingAlert & { delivered?: boolean; previous?: Threshold }

/** 枠ごとの、通知済みのしきい値。同じ枠で通知を繰り返さないために持つ */
export type Alerted = Record<string, Threshold & { unsent?: PendingUsage; keyChecked?: true }>

export function lastDelivered(entry: Alerted[string] | undefined): Threshold | undefined {
  if (!entry) return
  if (entry.unsent && !entry.unsent.delivered) return entry.unsent.previous
  return { level: entry.level, resets_at: entry.resets_at }
}

export function usageBody({ level, resets_at }: Threshold, now: number): string {
  const left = resets_at !== null && !hasReset(resets_at, now) ? `リセットまで ${span(resets_at - now)}` : null
  return [level >= EXHAUSTED ? '枠を使い切りました' : null, left].filter(Boolean).join('。') || `${level}% を使いました`
}

const windowParts = (account: string, w: UsageWindow) => w.scope ? [account, w.label, w.scope] : [account, w.label]

/** 旧キーは区切り文字を含む項目も : で連結していた。保存時の枠から移行先を一意に決められる記録だけを移す。 */
export function readAlerted(json: string, saved: UsageAccount[]): Alerted {
  const alerted = JSON.parse(json) as Alerted
  const destinations = new Map<string, string | null>()
  for (const account of saved) {
    for (const w of account.windows) {
      const parts = windowParts(account.name, w)
      const old = parts.join(':')
      const entry = alerted[old]
      if (!entry || entry.keyChecked) continue
      const key = notificationKey(...parts)
      if (old === key && !w.scope) continue
      const previous = destinations.get(old)
      destinations.set(old, previous === undefined || previous === key ? key : null)
    }
  }
  for (const [old, key] of destinations) {
    const entry = alerted[old]!
    // 通常の対象付きキーと移行先が曖昧なキーは残す。後で枠が消えても別の枠の旧キーと解釈し直さない。
    if (!key || key === old || alerted[key]) {
      entry.keyChecked = true
      continue
    }
    if (entry.unsent) entry.unsent.data.session_id = `usage:${key}`
    alerted[key] = entry
    delete alerted[old]
  }
  return alerted
}

/** 前に通知したときから、枠がリセットされたか。 */
function renewed(before: Alerted[string], w: UsageWindow): boolean {
  if (before.resets_at !== null && w.resets_at !== null) return w.resets_at - before.resets_at > SAME_WINDOW_MS
  // リセットの時刻が分からないときは、割合で見る。古い控えに戻っただけの小さな下がりは、戻ったとみなさない
  return w.used < before.level / 2
}

/**
 * いまの数字で出す通知と、次に渡す通知済みの記録。
 * 通知するのは、その枠でまだ通知していないしきい値に届いたときだけ。
 */
export function usageAlerts(alerted: Alerted, accounts: UsageAccount[], now: number): { alerts: Notification[]; alerted: Alerted } {
  // 見えなくなった枠の記録も、枠がリセットされる時刻までは残す。数字が一時的に取れないだけのことがある
  const next: Alerted = { ...alerted }
  const alerts: Notification[] = []
  // 同じ枠が 2 つ届いたら、多いほう（同じなら、リセットの時刻が後のほう）だけを見る。どちらも見ると、同じしきい値を 2 回通知する
  const windows = new Map<string, { account: UsageAccount; w: UsageWindow }>()
  for (const account of accounts) {
    for (const w of account.windows) {
      // リセットの時刻を過ぎた数字は、取り直せずに残っている前の枠のもの。新しい枠の通知には使わない
      if (hasReset(w.resets_at, now)) continue
      const key = notificationKey(...windowParts(account.name, w))
      const same = windows.get(key)
      if (!same || w.used > same.w.used || (w.used === same.w.used && (w.resets_at ?? 0) > (same.w.resets_at ?? 0))) windows.set(key, { account, w })
    }
  }
  for (const [key, { account, w }] of windows) {
    const before = alerted[key]
    const done = before && !renewed(before, w) ? before.level : 0
    const level = ALERT_AT.filter((at) => at <= w.used).pop() ?? 0
    if (level <= done) {
      if (before && done === 0) delete next[key]
      // 同じ枠のリセット予定が補正されたら、送り直しの期限も新しい予定に合わせる
      else if (before && w.resets_at !== null) next[key] = { ...before, resets_at: w.resets_at }
      continue
    }
    next[key] = { level, resets_at: w.resets_at }
    alerts.push({
      kind: 'wait',
      title: `[${level}%] ${windowParts(account.name, w).join(' ')}`,
      body: usageBody(next[key], now),
      url: '',
      session_id: `usage:${key}`,
    })
  }
  for (const [key, entry] of Object.entries(next)) {
    if (hasReset(entry.resets_at, now)) delete next[key]
  }
  return { alerts, alerted: next }
}

/**
 * 端末へ送れなかった通知を、通知済みの記録から外す。次に数字が届いたときに、もう一度通知するため。
 * `before` は通知する前の記録、`claimed` は usageAlerts が返した記録、`current` はいまの記録。
 * 送っているあいだに、ほかの POST が書き換えた枠（次のしきい値を通知したなど）には触らない
 */
export function withoutUnsent(before: Alerted, claimed: Alerted, current: Alerted, unsent: Notification[]): Alerted {
  const next = { ...current }
  for (const alert of unsent) {
    const key = alert.session_id.slice('usage:'.length)
    const entry = current[key]
    if (!entry || entry.level !== claimed[key]?.level || JSON.stringify(entry.unsent) !== JSON.stringify(claimed[key]?.unsent)) continue
    // 直前のしきい値も送信中のまま失敗したなら、通知済みには戻さない
    const delivered = lastDelivered(before[key])
    if (delivered) next[key] = entry.keyChecked ? { ...delivered, keyChecked: true } : delivered
    else delete next[key]
  }
  return next
}
