import assert from 'node:assert/strict'
import { test } from 'node:test'
import { failure, ok, start } from './worker.ts'

type Backend = ReturnType<typeof start>
const NOW = 1797140000000
const event = (name: string, at: number, extra: object = {}) => ({ id: `${name}-${at}`, machine: 'MacBook', agent: 'claude', session_id: 's1', event: name, at, cwd: '/x/factory', message: 'm', ...extra })
/** 端末へ送った知らせの、種類（同期なら状態）とセッション */
const sent = (backend: Backend) => backend.sent.map((m) => [m.data.kind ?? m.data.state, m.data.session_id])
/** 次の見回りの時刻にする */
const nextCron = async (t: { mock: { timers: { setTime(ms: number): void } } }, backend: Backend) => {
  t.mock.timers.setTime(Date.now() + 300_000)
  await backend.cron()
}
/** `sql` を含む文の実行を、`run` に置き換える。D1 の失敗や、処理の中断を表す */
function intercept(backend: Backend, sql: string, run: () => Promise<never>) {
  const prepare = backend.db.prepare
  backend.db.prepare = (text) => (text.includes(sql) ? { ...prepare(text), bind: () => ({ all: run, first: run, run }) as never, all: run, first: run, run } : prepare(text))
  return () => void (backend.db.prepare = prepare)
}

test('反映したあとに D1 が失敗しても、通知を失わない', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW })
  const backend = start(t)
  const restore = intercept(backend, 'FROM devices', () => Promise.reject(new Error('D1')))
  await backend.post('/v1/events', event('wait', 100))
  // フックが送り直しても、重複として捨てる
  assert.equal((await backend.post('/v1/events', event('wait', 100))).body.applied, false)
  assert.equal(backend.sent.length, 0)
  restore()
  await backend.settle()
  assert.deepEqual(sent(backend), [['wait', 's1']])
  await nextCron(t, backend)
  assert.equal(backend.sent.length, 1)
})

test('反映する前に D1 が失敗したら、フックの送り直しで反映して通知する', async (t) => {
  const backend = start(t)
  const restore = intercept(backend, 'COUNT', () => Promise.reject(new Error('D1')))
  assert.equal((await backend.post('/v1/events', event('wait', 100)).catch(() => ({ status: 500 }))).status, 500)
  restore()
  assert.equal((await backend.post('/v1/events', event('wait', 100))).body.pushed, 1)
})

test('時刻の無い出来事は、D1 を読む前の、届いた時刻に起きたことにする', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const backend = start(t)
  const prepare = backend.db.prepare
  backend.db.prepare = (sql) => {
    if (sql.includes('COUNT')) t.mock.timers.setTime(NOW + 1000)
    return prepare(sql)
  }
  await backend.post('/v1/events', { ...event('wait', 0), at: undefined })
  assert.equal(backend.sent[0]?.data.at, String(NOW))
})

test('反映したあとに処理が打ち切られても、見回りで通知する', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW })
  const backend = start(t)
  let stopped = false
  const restore = intercept(backend, 'FROM devices', () => ((stopped = true), new Promise<never>(() => {})))
  void backend.post('/v1/events', event('wait', 100))
  while (!stopped) await new Promise(setImmediate)
  backend.background.length = 0
  restore()
  // 送っている最中かもしれないので、すぐの見回りでは送らない
  await backend.cron()
  assert.equal(backend.sent.length, 0)
  await nextCron(t, backend)
  assert.deepEqual(sent(backend), [['wait', 's1']])
})

test('確認待ちを消す知らせは、届くまで見回りで送り直す', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW })
  const backend = start(t)
  await backend.post('/v1/events', event('wait', 100))
  backend.fcm = () => failure(429)
  await backend.post('/v1/events', event('resume', 200))
  await backend.settle()
  backend.fcm = ok
  await nextCron(t, backend)
  await nextCron(t, backend)
  assert.deepEqual(sent(backend), [['wait', 's1'], ['working', 's1'], ['working', 's1']])
  // 端末が、同じ出来事の再配信だと見分けられる
  assert.deepEqual(backend.sent.map((m) => m.data.event_id), ['wait-100', 'resume-200', 'resume-200'])
})

test('終わったセッションと、落ちていたセッションの確認待ちを消す知らせも、届くまで送り直す', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW })
  const backend = start(t)
  await backend.post('/v1/events', event('wait', 100))
  await backend.post('/v1/events', event('wait', 101, { session_id: 'dead' }))
  await backend.post('/v1/events', event('prompt', 102, { session_id: 'quiet' }))
  await backend.settle()
  backend.sent.length = 0
  backend.fcm = () => failure(503)
  await backend.post('/v1/events', event('end', 200, { alive: { claude: [] } }))
  await backend.settle()
  assert.deepEqual(backend.db.query('SELECT * FROM sessions'), [])
  backend.fcm = ok
  backend.sent.length = 0
  await nextCron(t, backend)
  // 通知の残っていないセッションの分は送らない
  assert.deepEqual(sent(backend).sort(), [['ended', 'dead'], ['ended', 's1']])
  backend.sent.length = 0
  await nextCron(t, backend)
  assert.equal(backend.sent.length, 0)
})

test('完了の通知が届かないまま次の入力が来ても、前の確認待ちを消す知らせを、届くまで送り直す', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW })
  const backend = start(t)
  await backend.post('/v1/events', event('wait', 100))
  backend.fcm = () => failure(429)
  await backend.post('/v1/events', event('stop', 200))
  await backend.post('/v1/events', event('prompt', 300))
  await backend.settle()
  backend.fcm = ok
  backend.sent.length = 0
  await nextCron(t, backend)
  assert.deepEqual(sent(backend), [['working', 's1']])
})

test('古い再開が遅れて届いても、終わった手番を実行中に戻さず、失敗の通知も消さない', async (t) => {
  const backend = start(t)
  await backend.post('/v1/events', event('wait', 100))
  await backend.post('/v1/events', event('fail', 200))
  backend.sent.length = 0
  const got = await backend.post('/v1/events', event('resume', 300))
  assert.deepEqual([got.body.applied, got.body.state], [true, 'idle'])
  assert.equal(backend.sent.length, 0)
  // ほかのセッションが一覧から消えたことを一緒に知らせても、このセッションの状態は伝えない（伝えると、端末が失敗の通知を消す）
  await backend.post('/v1/events', event('prompt', 1, { session_id: 'gone' }))
  backend.sent.length = 0
  await backend.post('/v1/events', event('resume', 310, { alive: { claude: ['s1'] } }))
  assert.deepEqual(sent(backend), [['unchanged', 's1']])
  // 時刻も伝えない（伝えると、まだ届いていない失敗の通知を、端末が古いものとして捨てる）
  assert.equal(backend.sent[0]?.data.at, undefined)
  // それより前に起きた確認待ちは、あとから届いても反映しない
  assert.equal((await backend.post('/v1/events', event('wait', 250))).body.applied, false)
})

test('長く空けるように指定された知らせを、同じセッションがまた落ちたときに、すぐ送らない', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW })
  const backend = start(t)
  await backend.post('/v1/events', event('wait', 100, { session_id: 'dead' }))
  await backend.settle()
  backend.fcm = () => failure(429, undefined, { 'Retry-After': '3600' })
  await backend.post('/v1/events', event('prompt', 200, { alive: { claude: ['s1'] } }))
  await backend.settle()
  await backend.post('/v1/events', event('prompt', 300, { session_id: 'dead' }))
  await backend.settle()
  backend.fcm = ok
  backend.sent.length = 0
  await backend.post('/v1/events', event('prompt', 400, { alive: { claude: ['s1'] } }))
  await backend.settle()
  assert.deepEqual(sent(backend).filter(([, id]) => id === 'dead'), [])
  t.mock.timers.setTime(Date.now() + 3600_000)
  await backend.cron()
  assert.deepEqual(sent(backend).filter(([, id]) => id === 'dead'), [['ended', 'dead']])
})

test('一覧に、本人が対応するまで残る通知が出ているかを付ける', async (t) => {
  const backend = start(t)
  const notice = async () => (await backend.get('/v1/sessions')).body.sessions[0].notice
  for (const [name, expected] of [['prompt', false], ['wait', true], ['resume', false], ['fail', true], ['start', false]] as const) {
    await backend.post('/v1/events', event(name, Date.now()))
    await new Promise((resolve) => setTimeout(resolve, 2))
    assert.equal(await notice(), expected, name)
  }
})
