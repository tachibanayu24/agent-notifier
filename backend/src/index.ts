import { Hono } from 'hono'
import { bearerAuth } from './auth.ts'
import { helpNotification, notificationFor, orderSessions, parseEvent, parseHelp } from './events.ts'
import { downNotification, overdue, parseHeartbeat, upNotification, type MachineRow } from './heartbeat.ts'
import { messagesFor, type Message } from './messages.ts'
import type { Notification } from './notification.ts'
import { notify, push, retrySoon, waitFor, type Delivery, type PushEnv } from './push.ts'
import { applyEvent, isLatest, keepUnsent, sweep, type SessionRow, type Unsent } from './sessions.ts'
import { parseUsage, usageAlerts, withoutUnsent, type Alerted } from './usage.ts'

type Bindings = PushEnv & { SHARED_SECRET: string }

/** 出来事が届かなくなったセッションを消すまでの時間。落ちたマシンの行を残さないため */
const STALE_AFTER_MS = 7 * 24 * 3600 * 1000
const app = new Hono<{ Bindings: Bindings }>()

app.get('/health', (c) => c.json({ ok: true, ts: Date.now() }))

app.use('/v1/*', bearerAuth)

// 呼んだ側が応答を待たずに切断しても、最後まで処理する。フックは待つのをやめると同じ出来事を送り直すが、
// それは重複として捨てるので、最初の処理が途中で止まると通知が失われる
app.use('/v1/*', async (c, next) => {
  const done = next()
  c.executionCtx.waitUntil(done)
  await done
})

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

app.post('/v1/events', async (c) => {
  const event = parseEvent(await c.req.json().catch(() => null))
  if (!event) return c.json({ error: 'invalid event' }, 400)
  const db = c.env.DB
  const now = Date.now()
  const result = await applyEvent(db, event, now)
  const { state, applied } = result

  const machines = await db.prepare('SELECT COUNT(DISTINCT machine) AS n FROM sessions').first<{ n: number }>()
  const notification = applied ? notificationFor(event, machines?.n ?? 1) : null
  // 先頭が、通知か、ウィジェットを更新させる知らせ。残りは、一覧から消えたセッションの続き
  let pushed = 0
  for (const [i, message] of messagesFor(event, result, notification, now).entries()) {
    const delivery = await push(c.env, message)
    if (i === 0) pushed = delivery.sent
    // フックを待たせないように、送り直しは応答を返したあとに行う
    if (delivery.retry.length > 0) c.executionCtx.waitUntil(redeliver(c.env, result.id, message, delivery))
  }
  return c.json({ ok: true, state, applied, notified: notification !== null, pushed })
})

/** 送っている最中の通知を、（ほかの）見回りに送らせない長さ */
const REDELIVERING_MS = 60_000

/**
 * 一時的な失敗で送れなかった端末へ送り直す。それでも 1 台にも送れなかった通知は、見回りで送り直す。
 * 通知は、待つあいだに次の出来事が届いたら（確認待ちに答えが出たなど）用済みになる
 */
async function redeliver(env: Bindings, eventId: string, message: Message, first: Delivery): Promise<void> {
  const { type, session_id: sessionId = '' } = message.data
  if (type !== 'notify') {
    await retrySoon(env, message, first, async () => true)
    return
  }
  const keep = (wait: number) => keepUnsent(env.DB, sessionId, eventId, { data: message.data, not_before: Date.now() + wait })
  // 待つ前に残す。待っているあいだに Workers が処理を打ち切っても、見回りで送り直せるように
  if (first.sent === 0) await keep(Math.max(waitFor(first.retry), REDELIVERING_MS))
  const { sent, retry } = await retrySoon(env, message, first, () => isLatest(env.DB, sessionId, eventId))
  if (first.sent > 0) return
  if (sent === 0 && retry.length > 0) await keep(waitFor(retry))
  else await keepUnsent(env.DB, sessionId, eventId, null)
}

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
  // 前の内容の読み取りと書き込みを 1 つのトランザクションにして、同時に届いたハートビートのうち 1 つだけが通知するようにする
  const [before] = await db.batch<MachineRow>([
    db.prepare('SELECT machine, seen_at, alerted_at, unsent FROM heartbeats WHERE machine = ?').bind(machine),
    db
      .prepare(
        `INSERT INTO heartbeats (machine, seen_at, alerted_at) VALUES (?, ?, NULL)
         ON CONFLICT(machine) DO UPDATE SET seen_at = excluded.seen_at, alerted_at = NULL, unsent = NULL`,
      )
      .bind(machine, now),
  ])
  const row = before?.results[0]
  const recovered = row !== undefined && row.alerted_at !== null
  const up = recovered ? upNotification(row, now) : row?.unsent ? (JSON.parse(row.unsent) as Notification) : null
  if (up && (await notify(c.env, up).catch(() => 0)) === 0) {
    // 次のハートビートで送り直す。送れないと、端末に途絶えの通知が残り続ける。もう途絶えを通知していたら、用済み
    await db
      .prepare('UPDATE heartbeats SET unsent = ?1 WHERE machine = ?2 AND alerted_at IS NULL')
      .bind(JSON.stringify(up), machine)
      .run()
  }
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
  const rows = await env.DB.prepare('SELECT machine, seen_at, alerted_at, unsent FROM heartbeats').all<MachineRow>()
  for (const row of overdue(rows.results ?? [], now)) {
    // 先に印を付ける。見てから通知するまでのあいだにハートビートが届いていたら、印は付かず、通知もしない
    const marked = await env.DB.prepare('UPDATE heartbeats SET alerted_at = ?1, unsent = NULL WHERE machine = ?2 AND seen_at = ?3')
      .bind(now, row.machine, row.seen_at)
      .run()
    if (marked.meta.changes === 0) continue
    const sent = await notify(env, downNotification(row, now)).catch(() => 0)
    if (sent > 0) continue
    // 1 台にも送れなかったら印を戻して、次の見回りでもう一度通知する。印だけが残ると、1 日のあいだ気づけない
    await env.DB.prepare('UPDATE heartbeats SET alerted_at = ?1, unsent = ?4 WHERE machine = ?2 AND alerted_at = ?3')
      .bind(row.alerted_at, row.machine, now, row.unsent)
      .run()
  }
}

/** 1 台にも送れなかったセッションの通知を送り直す。Cron Trigger から呼ばれる */
async function resendUnsent(env: Bindings): Promise<void> {
  /** 読んだときから変わっていなければ書き換える */
  const replace = async (sessionId: string, from: string, to: string | null): Promise<boolean> => {
    const written = await env.DB.prepare('UPDATE sessions SET unsent = ?1 WHERE session_id = ?2 AND unsent = ?3').bind(to, sessionId, from).run()
    return written.meta.changes > 0
  }
  const rows = await env.DB.prepare('SELECT session_id FROM sessions WHERE unsent IS NOT NULL').all<{ session_id: string }>()
  for (const { session_id } of rows.results ?? []) {
    // 前の通知を送っているあいだに用済みになっていたら送らないように、送る直前に読む
    const row = await env.DB.prepare('SELECT unsent FROM sessions WHERE session_id = ?').bind(session_id).first<{ unsent: string | null }>()
    if (!row?.unsent) continue
    const { data, not_before } = JSON.parse(row.unsent) as Unsent
    if (Date.now() < not_before) continue
    // 前の見回りが長引いて重なったときに、同じ通知を 2 回送らないように、送る前に時刻を先へ動かす
    const claimed = JSON.stringify({ data, not_before: Date.now() + REDELIVERING_MS } satisfies Unsent)
    if (!(await replace(session_id, row.unsent, claimed))) continue
    const { sent, retry } = await push(env, { data, priority: 'high' })
    const failed = sent === 0 && retry.length > 0
    await replace(session_id, claimed, failed ? JSON.stringify({ data, not_before: Date.now() + waitFor(retry) } satisfies Unsent) : null)
  }
}

export default {
  fetch: app.fetch,
  scheduled: (_controller, env, ctx) => {
    ctx.waitUntil(alertSilentMachines(env))
    ctx.waitUntil(resendUnsent(env))
  },
} satisfies ExportedHandler<Bindings>
