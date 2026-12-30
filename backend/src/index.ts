import { Hono } from 'hono'
import { bearerAuth } from './auth.ts'
import { deliver, deliverPending, refreshWidgets } from './delivery.ts'
import { CALLS, callNotification, notificationFor, orderSessions, parseEvent, parseCall } from './events.ts'
import { downNotification, overdue, parseHeartbeat, upNotification, type MachineRow } from './heartbeat.ts'
import { refreshData, syncData } from './messages.ts'
import type { Notification } from './notification.ts'
import { notify, type PushEnv } from './push.ts'
import { HAS_NOTICE, applyEvent, sweep, type SessionRow } from './sessions.ts'
import { claimAlerts, releaseUnsent } from './usage-record.ts'
import { parseUsage } from './usage.ts'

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
  // 通知は出来事の反映と同時に書くので、題に要るマシンの数は先に数える。ここで失敗しても、まだ反映していないので、フックが送り直せる
  const machines = await db
    .prepare('SELECT COUNT(*) AS n FROM (SELECT machine FROM sessions UNION SELECT ?)')
    .bind(event.machine)
    .first<{ n: number }>()
  const notification = notificationFor(event, machines?.n ?? 1)
  const { state, applied, changed, selfChanged, own, others, origin } = await applyEvent(db, event, now, notification)

  // フックを待たせないように、送り直しと、ほかのセッションの分は、応答を返したあとに行う
  const later = (work: Promise<unknown>) => c.executionCtx.waitUntil(work.catch(() => console.error('failed to deliver')))
  for (const pending of others) later(deliver(c.env, pending, later))
  let pushed = 0
  if (own) pushed = await deliver(c.env, own, later)
  else if (changed) {
    const data = selfChanged ? syncData(event.session_id, state ?? 'ended', origin) : refreshData(event.session_id)
    pushed = await refreshWidgets(c.env, data, later)
  }
  return c.json({ ok: true, state, applied, notified: applied && notification !== null, pushed })
})

for (const call of CALLS) {
  app.post(`/v1/${call}`, async (c) => {
    const request = parseCall(await c.req.json().catch(() => null))
    if (!request) return c.json({ error: 'machine, cwd and message required' }, 400)
    // セッションを持たないマシン（無人のジョブ）から呼ばれても、どのマシンかが題で分かるように数える
    const machines = await c.env.DB.prepare(
      'SELECT COUNT(*) AS n FROM (SELECT machine FROM sessions UNION SELECT ?)',
    )
      .bind(request.machine)
      .first<{ n: number }>()
    const pushed = await notify(c.env, callNotification(call, request, machines?.n ?? 1, crypto.randomUUID()))
    return c.json({ ok: true, pushed })
  })
}

app.get('/v1/sessions', async (c) => {
  const db = c.env.DB
  const now = Date.now()
  const rows = await db
    .prepare(`SELECT session_id, machine, machine_color, agent, workspace, name, cwd, url, state, since, ${HAS_NOTICE} AS notice FROM sessions WHERE updated_at >= ?`)
    .bind(now - STALE_AFTER_MS)
    .all<SessionRow & { notice: number }>()
  c.executionCtx.waitUntil(sweep(db, now, STALE_AFTER_MS).catch(() => {}))
  return c.json({ now, sessions: orderSessions((rows.results ?? []).map((row) => ({ ...row, notice: row.notice === 1 }))) })
})

app.post('/v1/usage', async (c) => {
  const accounts = parseUsage(await c.req.json().catch(() => null))
  if (!accounts) return c.json({ error: 'invalid usage' }, 400)
  const claimed = await claimAlerts(c.env.DB, accounts, Date.now())
  if (!claimed) return c.json({ error: 'usage is being updated' }, 503)
  const sent = await Promise.all(claimed.alerts.map((alert) => notify(c.env, alert).catch(() => 0)))
  const unsent = claimed.alerts.filter((_, i) => sent[i] === 0)
  await releaseUnsent(c.env.DB, claimed, unsent)
  return c.json({ ok: true, changed: claimed.changed, notified: claimed.alerts.length - unsent.length })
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
    // 先に印を付ける。見てから通知するまでのあいだに、ハートビートが届くか、重なったほかの見回りが印を付けていたら、通知しない
    const marked = await env.DB.prepare('UPDATE heartbeats SET alerted_at = ?1, unsent = NULL WHERE machine = ?2 AND seen_at = ?3 AND alerted_at IS ?4')
      .bind(now, row.machine, row.seen_at, row.alerted_at)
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

export default {
  fetch: app.fetch,
  scheduled: (_controller, env, ctx) => {
    ctx.waitUntil(alertSilentMachines(env))
    ctx.waitUntil(deliverPending(env))
  },
} satisfies ExportedHandler<Bindings>
