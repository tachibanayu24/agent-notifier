import { Hono } from 'hono'
import { bearerAuth } from './auth'
import { helpNotification, notificationFor, orderSessions, parseEvent, parseHelp } from './events'
import { FcmInvalidTokenError, sendFcm, type FcmEnv, type FcmPriority } from './fcm'
import { downNotification, overdue, parseHeartbeat, upNotification, type MachineRow } from './heartbeat'
import type { Notification } from './notification'
import { applyEvent, sweep, type SessionRow } from './sessions'
import { parseUsage, usageAlerts, withoutUnsent, type Alerted } from './usage'

type Bindings = FcmEnv & { DB: D1Database; SHARED_SECRET: string }

/** 出来事が届かなくなったセッションを消すまでの時間。落ちたマシンの行を残さないため */
const STALE_AFTER_MS = 7 * 24 * 3600 * 1000
const app = new Hono<{ Bindings: Bindings }>()

app.get('/health', (c) => c.json({ ok: true, ts: Date.now() }))

app.use('/v1/*', bearerAuth)

app.post('/v1/devices/register', async (c) => {
  const raw = await c.req.json<Record<string, unknown>>().catch(() => null)
  const short = (value: unknown, max: number) => (typeof value === 'string' && value.length > 0 && value.length <= max ? value : null)
  const body = { device_id: short(raw?.device_id, 200), fcm_token: short(raw?.fcm_token, 4096), name: short(raw?.name, 200) }
  if (!body.device_id || !body.fcm_token) {
    return c.json({ error: 'device_id and fcm_token required' }, 400)
  }
  // アプリを入れ直すと device_id が変わるので、同じトークンの古い行を消す
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM devices WHERE fcm_token = ? AND id != ?').bind(body.fcm_token, body.device_id),
    c.env.DB.prepare(
      `INSERT INTO devices (id, fcm_token, name, registered_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET fcm_token = excluded.fcm_token, name = excluded.name,
                                     registered_at = excluded.registered_at`,
    ).bind(body.device_id, body.fcm_token, body.name, Date.now()),
  ])
  return c.json({ ok: true })
})

/** 登録されている全端末へ送る。FCM が無効と答えたトークンは消す。返り値は届けられた件数。 */
async function push(env: Bindings, data: Record<string, string>, priority: FcmPriority): Promise<number> {
  const rows = await env.DB.prepare('SELECT fcm_token FROM devices').all<{ fcm_token: string }>()
  const tokens = (rows.results ?? []).map((r) => r.fcm_token)
  const results = await Promise.allSettled(tokens.map((token) => sendFcm(env, { token, data }, priority)))
  const invalid: string[] = []
  let sent = 0
  for (const r of results) {
    if (r.status === 'fulfilled') sent++
    else if (r.reason instanceof FcmInvalidTokenError) invalid.push(r.reason.token)
    else console.error(r.reason instanceof Error ? r.reason.message : 'FCM send failed')
  }
  if (invalid.length > 0) {
    await env.DB.prepare(`DELETE FROM devices WHERE fcm_token IN (${invalid.map(() => '?').join(',')})`)
      .bind(...invalid)
      .run()
  }
  return sent
}

/** 1 通の data メッセージに入れる、消えたセッションの ID の数。ID は長くて 200 文字 */
const ENDED_PER_MESSAGE = 12

const chunks = <T>(items: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size))

/** 通知として出す。寝ている端末も起こす */
const notify = (env: Bindings, notification: Notification & { at?: string; ended?: string }): Promise<number> =>
  push(env, { type: 'notify', ...notification }, 'high')

app.post('/v1/events', async (c) => {
  const event = parseEvent(await c.req.json().catch(() => null))
  if (!event) return c.json({ error: 'invalid event' }, 400)
  const db = c.env.DB
  const { state, applied, changed, ended } = await applyEvent(db, event, Date.now())

  const machines = await db.prepare('SELECT COUNT(DISTINCT machine) AS n FROM sessions').first<{ n: number }>()
  const notification = applied ? notificationFor(event, machines?.n ?? 1) : null
  // 一覧から消えたセッション。端末は、それらの確認待ちの通知を消す。
  // FCM の data は全体で 4096 バイトまでなので、多いときは分けて送る
  const [gone, ...more] = chunks(ended, ENDED_PER_MESSAGE).map((ids) => ids.join(','))
  const at = String(event.at ?? Date.now())
  const sync = (ids: string | undefined) => ({
    type: 'sync',
    session_id: event.session_id,
    state: applied ? (state ?? 'ended') : 'unchanged',
    at,
    ...(ids ? { ended: ids } : {}),
  })

  let pushed = 0
  if (notification) {
    pushed = await notify(c.env, { ...notification, at, ...(gone ? { ended: gone } : {}) })
  } else if (changed) {
    // 通知は出さず、ウィジェットを更新させる。寝ている端末を起こすほどではないので通常の優先度
    pushed = await push(c.env, sync(gone), 'normal')
  }
  for (const ids of more) await push(c.env, sync(ids), 'normal')
  return c.json({ ok: true, state, applied, notified: notification !== null, pushed })
})

app.post('/v1/help', async (c) => {
  const help = parseHelp(await c.req.json().catch(() => null))
  if (!help) return c.json({ error: 'machine, cwd and message required' }, 400)
  // セッションを持たないマシン（無人のジョブ）から呼ばれても、どのマシンかが題で分かるように数える
  const machines = await c.env.DB.prepare(
    'SELECT COUNT(*) AS n FROM (SELECT machine FROM sessions UNION SELECT ?)',
  )
    .bind(help.machine)
    .first<{ n: number }>()
  const pushed = await notify(c.env, helpNotification(help, machines?.n ?? 1))
  return c.json({ ok: true, pushed })
})

app.get('/v1/sessions', async (c) => {
  const db = c.env.DB
  const now = Date.now()
  const rows = await db
    .prepare('SELECT session_id, machine, agent, workspace, name, cwd, url, state, since FROM sessions WHERE updated_at >= ?')
    .bind(now - STALE_AFTER_MS)
    .all<SessionRow>()
  c.executionCtx.waitUntil(sweep(db, now, STALE_AFTER_MS).catch(() => {}))
  return c.json({ now, sessions: orderSessions(rows.results ?? []) })
})

app.post('/v1/usage', async (c) => {
  const accounts = parseUsage(await c.req.json().catch(() => null))
  if (!accounts) return c.json({ error: 'invalid usage' }, 400)
  const json = JSON.stringify(accounts)
  const current = await c.env.DB.prepare('SELECT accounts, alerted FROM usage WHERE id = 1').first<{
    accounts: string
    alerted: string
  }>()
  const now = Date.now()
  const before = current ? (JSON.parse(current.alerted) as Alerted) : {}
  const { alerts, alerted } = usageAlerts(before, accounts, now)
  // 内容が変わっていなければ書かない。D1 の書き込みを増やさないため。
  // 前に 1 台にも送れなかった通知があるときは、同じ内容でも、もう一度送る
  if (current?.accounts === json && alerts.length === 0) return c.json({ ok: true, changed: false, notified: 0 })
  // 先に通知する。1 台にも送れなかった通知は、通知済みにしない
  const unsent: Notification[] = []
  for (const alert of alerts) if ((await notify(c.env, alert)) === 0) unsent.push(alert)
  const next = JSON.stringify(withoutUnsent(before, alerted, unsent))
  if (current?.accounts !== json || current.alerted !== next) {
    await c.env.DB.prepare(
      `INSERT INTO usage (id, accounts, alerted, updated_at) VALUES (1, ?1, ?2, ?3)
       ON CONFLICT(id) DO UPDATE SET accounts = excluded.accounts, alerted = excluded.alerted,
         updated_at = CASE WHEN usage.accounts = excluded.accounts THEN usage.updated_at ELSE excluded.updated_at END`,
    )
      .bind(json, next, now)
      .run()
  }
  return c.json({ ok: true, changed: current?.accounts !== json, notified: alerts.length - unsent.length })
})

app.get('/v1/usage', async (c) => {
  const row = await c.env.DB.prepare('SELECT accounts, updated_at FROM usage WHERE id = 1').first<{
    accounts: string
    updated_at: number
  }>()
  return c.json({ now: Date.now(), updated_at: row?.updated_at ?? null, accounts: row ? JSON.parse(row.accounts) : [] })
})

app.post('/v1/heartbeat', async (c) => {
  const machine = parseHeartbeat(await c.req.json().catch(() => null))
  if (!machine) return c.json({ error: 'machine required' }, 400)
  const db = c.env.DB
  const now = Date.now()
  const row = await db
    .prepare('SELECT machine, seen_at, alerted_at FROM heartbeats WHERE machine = ?')
    .bind(machine)
    .first<MachineRow>()
  await db
    .prepare(
      `INSERT INTO heartbeats (machine, seen_at, alerted_at) VALUES (?, ?, NULL)
       ON CONFLICT(machine) DO UPDATE SET seen_at = excluded.seen_at, alerted_at = NULL`,
    )
    .bind(machine, now)
    .run()
  const recovered = row !== null && row.alerted_at !== null
  if (recovered) await notify(c.env, upNotification(row, now))
  return c.json({ ok: true, recovered })
})

/** 見張りから外す。マシンをやめるときに呼ぶ。呼ばなければ、途絶えとして通知が続く */
app.delete('/v1/heartbeat/:machine', async (c) => {
  const result = await c.env.DB.prepare('DELETE FROM heartbeats WHERE machine = ?').bind(c.req.param('machine')).run()
  return c.json({ ok: true, removed: result.meta.changes > 0 })
})

/** ハートビートが途絶えたマシンを通知する。Cron Trigger から呼ばれる */
async function alertSilentMachines(env: Bindings): Promise<void> {
  const now = Date.now()
  const rows = await env.DB.prepare('SELECT machine, seen_at, alerted_at FROM heartbeats').all<MachineRow>()
  for (const row of overdue(rows.results ?? [], now)) {
    // 先に印を付ける。見てから通知するまでのあいだにハートビートが届いていたら、印は付かず、通知もしない
    const marked = await env.DB.prepare('UPDATE heartbeats SET alerted_at = ?1 WHERE machine = ?2 AND seen_at = ?3')
      .bind(now, row.machine, row.seen_at)
      .run()
    if (marked.meta.changes === 0) continue
    if ((await notify(env, downNotification(row, now))) > 0) continue
    // 1 台にも送れなかったら印を戻して、次の見回りでもう一度通知する。印だけが残ると、1 日のあいだ気づけない
    await env.DB.prepare('UPDATE heartbeats SET alerted_at = ?1 WHERE machine = ?2 AND alerted_at = ?3')
      .bind(row.alerted_at, row.machine, now)
      .run()
  }
}

export default {
  fetch: app.fetch,
  scheduled: (_controller, env, ctx) => ctx.waitUntil(alertSilentMachines(env)),
} satisfies ExportedHandler<Bindings>
