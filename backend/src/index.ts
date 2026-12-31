import { Hono } from 'hono'
import { bearerAuth } from './auth.ts'
import { deliver, deliverPending, notificationOrder, pendingAlert, refreshWidgets, retryFor, type PendingAlert } from './delivery.ts'
import { CALLS, callNotification, hasFutureTime, isTooFarAhead, machineName, notificationFor, orderSessions, parseEvent, parseCall } from './events.ts'
import { downNotification, overdue, parseHeartbeat, upNotification, type MachineRow } from './heartbeat.ts'
import { messageOf, refreshData, syncData } from './messages.ts'
import { notify, push, type PushEnv } from './push.ts'
import { HAS_NOTICE, SENDING_MS, applyEvent, sweep, type SessionRow } from './sessions.ts'
import { claimAlerts, deliverAlerts, retryAlerts } from './usage-record.ts'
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
  const now = Date.now()
  if (!event || hasFutureTime(event, now)) return c.json({ error: 'invalid event' }, 400)
  const db = c.env.DB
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
    const id = crypto.randomUUID()
    const order = call === 'help' ? { ...(await notificationOrder(c.env.DB, Date.now())), event_id: id } : {}
    const pushed = await notify(c.env, { ...callNotification(call, request, machines?.n ?? 1, id), ...order })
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
  const now = Date.now()
  if (!accounts || accounts.some((a) => isTooFarAhead(a.updated_at, now))) return c.json({ error: 'invalid usage' }, 400)
  const claimed = await claimAlerts(c.env.DB, accounts, now)
  if (!claimed) return c.json({ error: 'usage is being updated' }, 503)
  const notified = await deliverAlerts(c.env, claimed)
  return c.json({ ok: true, changed: claimed.changed, notified })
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
  // 復帰の通知には、途絶える前の時刻が要る。読んだ行が変わっていないときだけ、復帰と通知を一緒に書く
  for (let i = 0; i < 5; i++) {
    const row = await db.prepare('SELECT machine, seen_at, alerted_at, unsent FROM heartbeats WHERE machine = ?').bind(machine).first<MachineRow>()
    if (!row) {
      const added = await db.prepare('INSERT INTO heartbeats (machine, seen_at) VALUES (?, ?) ON CONFLICT DO NOTHING').bind(machine, now).run()
      if (added.meta.changes > 0) return c.json({ ok: true, recovered: false })
      continue
    }
    const recovered = row.alerted_at !== null
    const { pending } = heartbeatRetry(row)
    const up = recovered ? pendingAlert(upNotification(row, now), now) : claimHeartbeat(pending, now)
    const unsent = up ?? pending
    if (!(await writeHeartbeat(db, row, now, null, unsent && JSON.stringify(unsent)))) continue
    if (up) await deliverHeartbeat(c.env, machine, up)
    return c.json({ ok: true, recovered })
  }
  return c.json({ error: 'heartbeat is being updated' }, 503)
})

/** 途絶えが 1 台にも届かないまま復帰したら、前の復帰の再送だけが必要になる */
type DeferredDown = { not_before: number; previous: PendingAlert | null }

function heartbeatRetry(row: MachineRow) {
  const saved = row.unsent ? JSON.parse(row.unsent) as PendingAlert | DeferredDown : null
  if (saved && 'previous' in saved) return { downNotBefore: saved.not_before, pending: saved.previous }
  return { downNotBefore: 0, pending: saved }
}

/** 見回りとハートビートが重なっても、片方だけが送り直す */
function claimHeartbeat(pending: PendingAlert | null, now: number): PendingAlert | null {
  return pending && pending.not_before <= now ? { ...pending, not_before: now + SENDING_MS } : null
}

async function writeHeartbeat(db: D1Database, row: MachineRow, seen: number, alerted: number | null, unsent: string | null): Promise<boolean> {
  const written = await db.prepare(
    `UPDATE heartbeats SET seen_at = ?1, alerted_at = ?2, unsent = ?3
     WHERE machine = ?4 AND seen_at = ?5 AND alerted_at IS ?6 AND unsent IS ?7`,
  ).bind(seen, alerted, unsent, row.machine, row.seen_at, row.alerted_at, row.unsent).run()
  return written.meta.changes > 0
}

/** 送っているあいだに復帰したり、また途絶えたりしていれば、残した通知はもう用済み */
async function deliverHeartbeat(env: PushEnv, machine: string, pending: PendingAlert, beforeDown?: MachineRow): Promise<void> {
  const result = await push(env, messageOf(pending.data), pending.devices).catch(() => null)
  if (!result) return
  const json = JSON.stringify(pending)
  let retry = retryFor(pending, result)
  if (beforeDown && result.sent === 0) {
    // 途絶えを通知済みにせず、次の見回りでも FCM の指定時刻まで待つ
    const previous = heartbeatRetry(beforeDown).pending
    const unsent = retry ? { not_before: retry.not_before, previous } satisfies DeferredDown : previous
    await env.DB.prepare('UPDATE heartbeats SET alerted_at = ?1, unsent = ?2 WHERE machine = ?3 AND unsent = ?4')
      .bind(beforeDown.alerted_at, unsent && JSON.stringify(unsent), machine, json).run()
    return
  }
  if (!pending.devices && result.sent === 0) {
    // まだ 1 台にも送れていなければ、再登録された端末も再送先に含める
    retry = { ...pending, not_before: retry?.not_before ?? 0 }
  }
  await env.DB.prepare('UPDATE heartbeats SET unsent = ?1 WHERE machine = ?2 AND unsent = ?3')
    .bind(retry && JSON.stringify(retry), machine, json).run()
}

/** 見張りから外す。マシンをやめるときに呼ぶ。呼ばなければ、途絶えとして通知が続く */
app.delete('/v1/heartbeat/:machine', async (c) => {
  const machine = machineName(c.req.param('machine'))
  if (!machine) return c.json({ error: 'invalid machine' }, 400)
  const result = await c.env.DB.prepare('DELETE FROM heartbeats WHERE machine = ?').bind(machine).run()
  return c.json({ ok: true, removed: result.meta.changes > 0 })
})

/** ハートビートが途絶えたマシンを通知する。Cron Trigger から呼ばれる */
async function alertSilentMachines(env: Bindings): Promise<void> {
  const now = Date.now()
  const rows = await env.DB.prepare('SELECT machine, seen_at, alerted_at, unsent FROM heartbeats').all<MachineRow>()
  const silent = new Set(overdue(rows.results, now))
  for (const row of rows.results) {
    const retry = heartbeatRetry(row)
    if (silent.has(row)) {
      if (now < retry.downNotBefore) continue
      const down = pendingAlert(downNotification(row, now), now)
      if (await writeHeartbeat(env.DB, row, row.seen_at, now, JSON.stringify(down))) {
        await deliverHeartbeat(env, row.machine, down, row)
      }
    } else {
      const pending = claimHeartbeat(retry.pending, now)
      if (pending && await writeHeartbeat(env.DB, row, row.seen_at, row.alerted_at, JSON.stringify(pending))) {
        await deliverHeartbeat(env, row.machine, pending)
      }
    }
  }
}

export default {
  fetch: app.fetch,
  scheduled: (_controller, env, ctx) => {
    ctx.waitUntil(alertSilentMachines(env))
    const now = Date.now()
    ctx.waitUntil(sweep(env.DB, now, STALE_AFTER_MS).then(() => deliverPending(env, now - STALE_AFTER_MS)))
    ctx.waitUntil(retryAlerts(env, Date.now()))
  },
} satisfies ExportedHandler<Bindings>
