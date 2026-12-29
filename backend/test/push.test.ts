import assert from 'node:assert/strict'
import { test } from 'node:test'
import { failure, ok, start } from './worker.ts'

const event = (name: string, at: number, extra: object = {}) => ({ id: `${name}-${at}`, machine: 'MacBook', agent: 'claude', session_id: 's1', event: name, at, cwd: '/x/factory', message: 'm', ...extra })
const unsent = (backend: ReturnType<typeof start>) => backend.db.query('SELECT unsent FROM sessions').map((r) => r.unsent && JSON.parse(r.unsent).data.title)
const WAIT = '✋ [WAIT] factory'

test('FCM の一時的な失敗では、応答を返してから、送れなかった端末だけへ送り直す', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const backend = start(t, { devices: ['phone', 'tablet'] })
  let failures = 1
  backend.fcm = (m) => (m.token === 'phone' && failures-- > 0 ? failure(503) : ok(m))
  assert.equal((await backend.post('/v1/events', event('wait', 1))).body.pushed, 1)
  await backend.settle()
  assert.deepEqual(backend.sent.map((m) => m.token).sort(), ['phone', 'phone', 'tablet'])
  assert.deepEqual(unsent(backend), [null])
})

test('つながらなかったときも送り直す', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const backend = start(t)
  backend.fcm = () => {
    backend.fcm = ok
    throw new TypeError('network')
  }
  await backend.post('/v1/events', event('wait', 1))
  await backend.settle()
  assert.equal(backend.sent.length, 2)
})

test('送り直しても 1 台にも送れなかった通知は、次の見回りで送り直す', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1797140000000 })
  const backend = start(t)
  backend.fcm = () => failure(500)
  await backend.post('/v1/events', event('wait', 1))
  await backend.settle()
  assert.equal(backend.sent.length, 2)
  assert.deepEqual(unsent(backend), [WAIT])
  // まだ送れない
  t.mock.timers.setTime(Date.now() + 300_000)
  await backend.cron()
  assert.deepEqual(unsent(backend), [WAIT])
  backend.fcm = ok
  t.mock.timers.setTime(Date.now() + 300_000)
  await backend.cron()
  assert.deepEqual(unsent(backend), [null])
  // 同じ時刻のまま送るので、端末が順序を見分けられる
  assert.deepEqual([backend.sent.at(-1)?.data.title, backend.sent.at(-1)?.data.at], [WAIT, '1'])
  const count = backend.sent.length
  await backend.cron()
  assert.equal(backend.sent.length, count)
})

test('見回りが重なっても、同じ通知を 2 回送らない', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1797140000000 })
  const backend = start(t)
  backend.fcm = () => failure(429)
  await backend.post('/v1/events', event('wait', 1))
  await backend.settle()
  t.mock.timers.setTime(1797140000000 + 300_000)
  const before = backend.sent.length
  let answer = () => {}
  backend.fcm = () => new Promise((resolve) => (answer = () => resolve(Response.json({}))))
  const first = backend.cron()
  while (backend.sent.length === before) await new Promise(setImmediate)
  await backend.cron()
  assert.equal(backend.sent.length, before + 1)
  answer()
  await first
  assert.deepEqual(unsent(backend), [null])
})

test('送る量の制限では、すぐに送り直さず、次の見回りに任せる', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const backend = start(t)
  backend.fcm = () => failure(429)
  await backend.post('/v1/events', event('wait', 1))
  await backend.settle()
  assert.equal(backend.sent.length, 1)
  assert.deepEqual(unsent(backend), [WAIT])
})

test('答えが出た確認待ちは、見回りで送り直さない', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const backend = start(t)
  backend.fcm = () => failure(429)
  await backend.post('/v1/events', event('wait', 1))
  await backend.settle()
  backend.fcm = ok
  await backend.post('/v1/events', event('resume', 2))
  const count = backend.sent.length
  await backend.cron()
  assert.equal(backend.sent.length, count)
})

test('送り直すのを待つあいだに答えが出た確認待ちは、送り直さない', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const backend = start(t)
  backend.fcm = () => failure(503)
  await backend.post('/v1/events', event('wait', 1))
  backend.fcm = ok
  await backend.post('/v1/events', event('resume', 2))
  await backend.settle()
  assert.deepEqual(backend.sent.map((m) => m.data.type), ['notify', 'sync'])
  assert.deepEqual(unsent(backend), [null])
})

test('送り直すのを待つあいだに処理が打ち切られても、見回りで送り直す', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1797140000000 })
  const backend = start(t)
  backend.fcm = () => failure(503)
  await backend.post('/v1/events', event('wait', 1))
  // 待ちが明ける前に打ち切られた
  for (let i = 0; i < 5; i++) await new Promise(setImmediate)
  backend.fcm = ok
  // 打ち切られていなければ送り直している最中なので、すぐの見回りでは送らない
  backend.background.length = 0
  await backend.cron()
  assert.equal(backend.sent.length, 1)
  t.mock.timers.reset()
  t.mock.timers.enable({ apis: ['Date'], now: 1797140000000 + 300_000 })
  await backend.cron()
  assert.equal(backend.sent.length, 2)
})

test('通知が用済みになっても、一緒に分かった、消えたセッションは知らせる', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const backend = start(t)
  await backend.post('/v1/events', event('wait', 1, { session_id: 'dead' }))
  backend.fcm = () => failure(503)
  await backend.post('/v1/events', event('wait', 2, { alive: { claude: ['s1'] } }))
  backend.fcm = ok
  await backend.post('/v1/events', event('resume', 3))
  const before = backend.sent.length
  await backend.settle()
  assert.deepEqual(backend.sent.slice(before).map((m) => [m.data.state, m.data.session_id]), [['ended', 'dead']])
})

test('見回りは、FCM に指定された長さを空けてから送り直す', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1797140000000 })
  const backend = start(t)
  backend.fcm = () => failure(429, undefined, { 'Retry-After': '600' })
  await backend.post('/v1/events', event('wait', 1))
  await backend.settle()
  t.mock.timers.setTime(1797140000000 + 300_000)
  await backend.cron()
  assert.equal(backend.sent.length, 1)
  // もう一度断られたら、そこからまた空ける
  t.mock.timers.setTime(1797140000000 + 700_000)
  await backend.cron()
  assert.equal(backend.sent.length, 2)
  t.mock.timers.setTime(1797140000000 + 1_000_000)
  await backend.cron()
  assert.equal(backend.sent.length, 2)
  backend.fcm = ok
  t.mock.timers.setTime(1797140000000 + 1_400_000)
  await backend.cron()
  assert.equal(backend.sent.length, 3)
  assert.deepEqual(unsent(backend), [null])
})

test('失敗の応答の本文を読めなくても、送り直す', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const backend = start(t)
  backend.fcm = () => {
    backend.fcm = ok
    return new Response(new ReadableStream({ start: (c) => c.error(new Error('reset')) }), { status: 503 })
  }
  await backend.post('/v1/events', event('wait', 1))
  await backend.settle()
  assert.equal(backend.sent.length, 2)
})

test('時間を空けても送れない失敗と、端末が無いときは、送り直さない', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const backend = start(t)
  backend.fcm = () => failure(403)
  await backend.post('/v1/events', event('wait', 1))
  await backend.settle()
  assert.equal(backend.sent.length, 1)
  assert.deepEqual(unsent(backend), [null])
  backend.db.query('DELETE FROM devices')
  await backend.post('/v1/events', event('wait', 2))
  await backend.settle()
  assert.deepEqual(unsent(backend), [null])
})

test('ウィジェットを更新させるだけの知らせは、まとめて、短い期限を付けて送る', async (t) => {
  const backend = start(t)
  await backend.post('/v1/events', event('prompt', 1))
  await backend.post('/v1/events', event('wait', 2))
  // 確認待ちの通知を消す知らせは、失われると通知が残るので、まとめない
  await backend.post('/v1/events', event('resume', 3))
  await backend.post('/v1/events', event('end', 4))
  assert.deepEqual(backend.sent.map((m) => [m.data.type, m.android]), [
    ['sync', { priority: 'normal', collapse_key: 'sync', ttl: '900s' }],
    ['notify', { priority: 'high' }],
    ['sync', { priority: 'normal' }],
    // 端末に通知が残っていないセッションの終わりは、一覧を取り直させるだけ
    ['sync', { priority: 'normal', collapse_key: 'sync', ttl: '900s' }],
  ])
})
