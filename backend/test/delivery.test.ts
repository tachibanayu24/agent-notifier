import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseUsage, type Alerted } from '../src/usage.ts'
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
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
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
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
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

test('一部の端末にだけ送れたら、見回りではまだ送れていない端末にだけ送り直す', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW })
  const backend = start(t, { devices: ['phone', 'tablet', 'watch'] })
  backend.fcm = (m) => m.token === 'tablet' ? ok(m) : failure(429)
  await backend.post('/v1/events', event('wait', 100))
  await backend.settle()
  backend.sent.length = 0
  backend.fcm = (m) => m.token === 'phone' ? failure(429) : ok(m)
  await nextCron(t, backend)
  assert.deepEqual(backend.sent.map((m) => m.token).sort(), ['phone', 'watch'])
  backend.sent.length = 0
  backend.fcm = ok
  await nextCron(t, backend)
  await nextCron(t, backend)
  assert.deepEqual(backend.sent.map((m) => m.token), ['phone'])
})

for (const title of ['[90%] claude 5h', '[DOWN] mini', '[UP] mini']) {
  test(`${title} を記録した直後に処理が打ち切られても、見回りで 1 回だけ通知する`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const backend = start(t)
    let stopped = false
    const restore = intercept(backend, 'FROM devices', () => ((stopped = true), new Promise<never>(() => {})))
    if (title.startsWith('[90%]')) {
      void backend.post('/v1/usage', { accounts: [{ name: 'claude', windows: [{ label: '5h', used: 91 }] }] })
    } else {
      const down = title.startsWith('[DOWN]')
      backend.db.query('INSERT INTO heartbeats (machine, seen_at, alerted_at) VALUES (?, ?, ?)', 'mini', NOW - 3600_000, down ? null : NOW - 600_000)
      if (down) void backend.cron()
      else void backend.post('/v1/heartbeat', { machine: 'mini' })
    }
    while (!stopped) await new Promise(setImmediate)
    backend.background.length = 0
    restore()
    await backend.cron()
    assert.deepEqual(backend.sent, [])
    await nextCron(t, backend)
    await nextCron(t, backend)
    assert.deepEqual(backend.sent.map((m) => m.data.title), [title])
  })
}

test('同じミリ秒の確認待ちと再開は、フックで付けた順序で反映して端末にも伝える', async (t) => {
  const backend = start(t)
  await backend.post('/v1/events', event('prompt', 1))
  await backend.post('/v1/events', event('resume', 100, { seq: 10 }))
  assert.equal((await backend.post('/v1/events', event('wait', 100, { seq: 9 }))).body.applied, false)
  await backend.post('/v1/events', event('wait', 100, { seq: 11, id: 'next' }))
  assert.equal((await backend.post('/v1/events', event('resume', 100, { seq: 8, id: 'old' }))).body.applied, false)
  await backend.post('/v1/events', event('resume', 100, { seq: 12, id: 'answered' }))
  assert.deepEqual(backend.sent.slice(1).map((m) => [m.data.kind ?? m.data.state, m.data.seq]), [['wait', '11'], ['working', '12']])
})

test('送り直す前にトークンが変わっても、未送信の端末の新しいトークンだけに送る', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW })
  const backend = start(t, { devices: ['phone', 'tablet', 'old'] })
  backend.fcm = (m) => m.token === 'old' ? failure(404, 'UNREGISTERED') : m.token === 'phone' ? failure(503) : ok(m)
  await backend.post('/v1/events', event('wait', 100))
  await backend.settle()
  await backend.post('/v1/devices/register', { device_id: 'phone', fcm_token: 'new' })
  await backend.post('/v1/devices/register', { device_id: 'watch', fcm_token: 'watch' })
  backend.sent.length = 0
  backend.fcm = ok
  await nextCron(t, backend)
  assert.deepEqual(backend.sent.map((m) => m.token), ['new'])
})

for (const lost of ['削除済み', 'トークン無効']) {
  test(`利用枠の再送先がすべて${lost}で一度も届かなければ、再登録後に同じしきい値を通知する`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const backend = start(t)
    const usage = { accounts: [{ name: 'claude', windows: [{ label: '5h', used: 91 }] }] }
    backend.fcm = () => failure(503)
    await backend.post('/v1/usage', usage)
    if (lost === '削除済み') backend.db.query('DELETE FROM devices')
    backend.fcm = () => failure(404, 'UNREGISTERED')
    await nextCron(t, backend)
    await backend.post('/v1/devices/register', { device_id: 'phone', fcm_token: 'new' })
    backend.fcm = ok
    backend.sent.length = 0
    await backend.post('/v1/usage', usage)
    await backend.post('/v1/usage', usage)
    assert.deepEqual(backend.sent.map((m) => [m.token, m.data.title]), [['new', '[90%] claude 5h']])
  })
}

const usageWithColon = (used: number) => ({ accounts: [{ name: 'x:5h', windows: [{ label: '7d', used }] }] })
const scoped = { name: 'x', windows: [{ label: '5h', scope: '7d', used: 90 }] }
const newKey = ':["x:5h","7d"]'

function saveLegacyUsage(backend: Backend, entry: Alerted[string]) {
  backend.db.query('INSERT INTO usage (id, accounts, alerted, updated_at) VALUES (1, ?, ?, ?)',
    JSON.stringify(parseUsage(usageWithColon(entry.level))), JSON.stringify({ 'x:5h:7d': entry }), NOW)
}

test('旧キーで通知済みの 90% は同じ POST で再通知せず、次の 100% だけを通知する', async (t) => {
  const backend = start(t)
  const entry = { level: 90, resets_at: null }
  saveLegacyUsage(backend, entry)
  assert.deepEqual((await backend.post('/v1/usage', usageWithColon(90))).body, { ok: true, changed: false, notified: 0 })
  const [saved] = backend.db.query('SELECT alerted, updated_at FROM usage')
  assert.deepEqual(JSON.parse(saved!.alerted), { [newKey]: entry })
  assert.equal(saved!.updated_at, NOW)
  await backend.post('/v1/usage', usageWithColon(100))
  assert.deepEqual(backend.sent.map((m) => m.data.title), ['[100%] x:5h 7d'])
})

test('保存済みの枠の旧キーが新しい枠と衝突したら、新しい枠だけに通知する', async (t) => {
  const backend = start(t)
  saveLegacyUsage(backend, { level: 90, resets_at: null })
  await backend.post('/v1/usage', { accounts: [...usageWithColon(90).accounts, scoped] })
  assert.deepEqual(sent(backend), [['wait', 'usage:x:5h:7d']])
})

test('保存時に旧キーが衝突していたら、片方の枠が消えても移行先を推測しない', async (t) => {
  const backend = start(t)
  saveLegacyUsage(backend, { level: 90, resets_at: null })
  const accounts = [...usageWithColon(90).accounts, { name: 'x', windows: [{ label: '5h:7d', used: 90 }] }]
  backend.db.query('UPDATE usage SET accounts = ?', JSON.stringify(parseUsage({ accounts })))
  await backend.post('/v1/usage', usageWithColon(80))
  await backend.post('/v1/usage', usageWithColon(90))
  assert.deepEqual(sent(backend), [['wait', `usage:${newKey}`]])
})

test('対象のある枠が一時的に消えても、その記録を別の枠の旧キーと取り違えない', async (t) => {
  const backend = start(t)
  await backend.post('/v1/usage', { accounts: [scoped] })
  await backend.post('/v1/usage', usageWithColon(80))
  await backend.post('/v1/usage', usageWithColon(90))
  await backend.post('/v1/usage', { accounts: [scoped] })
  assert.deepEqual(sent(backend), [['wait', 'usage:x:5h:7d'], ['wait', `usage:${newKey}`]])
})

test('POST より先に見回りが来たら、旧キーの再送先だけに新キーで送り、通知済みの 90% を復元する', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const backend = start(t, { devices: ['phone', 'tablet'] })
  const previous = { level: 90, resets_at: null }
  saveLegacyUsage(backend, {
    level: 100, resets_at: null,
    unsent: {
      data: { type: 'notify', kind: 'wait', title: '[100%] x:5h 7d', body: '', url: '', session_id: 'usage:x:5h:7d', event_id: 'original' },
      not_before: NOW, devices: ['phone'], previous,
    },
  })
  backend.fcm = () => failure(404, 'UNREGISTERED')
  await backend.cron()
  assert.deepEqual(backend.sent.map(({ token, data }) => [token, data.session_id, data.event_id]), [['phone', `usage:${newKey}`, 'original']])
  assert.deepEqual(JSON.parse(backend.db.query('SELECT alerted FROM usage')[0]!.alerted), { [newKey]: previous })
})

test('100% の再送先を失っても、通知済みの 90% は再通知しない', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const backend = start(t)
  const usage = (used: number) => backend.post('/v1/usage', { accounts: [{ name: 'claude', windows: [{ label: '5h', used }] }] })
  await usage(91)
  backend.fcm = () => failure(503)
  await usage(100)
  backend.fcm = () => failure(404, 'UNREGISTERED')
  await nextCron(t, backend)
  await backend.post('/v1/devices/register', { device_id: 'phone', fcm_token: 'new' })
  backend.fcm = ok
  backend.sent.length = 0
  await usage(91)
  await usage(100)
  assert.deepEqual(backend.sent.map((m) => m.data.title), ['[100%] claude 5h'])
})

test('利用枠が再送で一部の端末に届いたら、残りのトークンが無効になっても同じしきい値を再通知しない', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const backend = start(t, { devices: ['phone', 'tablet'] })
  const usage = { accounts: [{ name: 'claude', windows: [{ label: '5h', used: 91 }] }] }
  backend.fcm = () => failure(503)
  await backend.post('/v1/usage', usage)
  backend.fcm = (m) => m.token === 'phone' ? ok(m) : failure(503)
  await nextCron(t, backend)
  backend.fcm = () => failure(404, 'UNREGISTERED')
  await nextCron(t, backend)
  backend.fcm = ok
  assert.equal((await backend.post('/v1/usage', usage)).body.notified, 0)
})

test('利用枠の再送時にリセットまでの残り時間を計算し直す', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const backend = start(t)
  backend.fcm = () => failure(503)
  await backend.post('/v1/usage', { accounts: [{ name: 'claude', windows: [
    { label: '5h', used: 91, resets_at: NOW + 2 * 3600_000 },
    { label: '7d', used: 100, resets_at: NOW + 2 * 3600_000 },
  ] }] })
  backend.fcm = ok
  const order = () => backend.sent.map(({ data }) => [data.at, data.seq, data.event_id])
  const original = order()
  backend.sent.length = 0
  t.mock.timers.setTime(NOW + 3600_000)
  await backend.cron()
  assert.deepEqual(order(), original)
  assert.deepEqual(Object.fromEntries(backend.sent.map((m) => [m.data.title, m.data.body])), {
    '[90%] claude 5h': 'リセットまで 1 時間',
    '[100%] claude 7d': '枠を使い切りました。リセットまで 1 時間',
  })
})

test('見回りでは、リセットされた枠と、次のしきい値を知らせた枠を送り直さない', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const backend = start(t, { devices: ['phone', 'tablet'] })
  backend.fcm = (m) => m.token === 'phone' ? failure(429) : ok(m)
  const usage = (used: number) => ({ accounts: [{ name: 'claude', windows: [
    { label: '5h', used: 95, resets_at: NOW + 300_000 },
    { label: '7d', used },
    { label: '30m', used: 99 },
  ] }] })
  await backend.post('/v1/usage', usage(95))
  backend.fcm = ok
  await backend.post('/v1/usage', usage(100))
  backend.sent.length = 0
  await nextCron(t, backend)
  await nextCron(t, backend)
  assert.deepEqual(backend.sent.map((m) => [m.token, m.data.title]), [['phone', '[90%] claude 30m']])
})

for (const kind of ['DOWN', 'UP']) {
  test(`[${kind}] が全端末で一時的に失敗しても Retry-After まで再送しない`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW })
    const backend = start(t)
    const beat = () => backend.post('/v1/heartbeat', { machine: 'mini' })
    backend.db.query('INSERT INTO heartbeats (machine, seen_at, alerted_at) VALUES (?, ?, ?)', 'mini', NOW - 3600_000, kind === 'DOWN' ? null : NOW - 600_000)
    backend.fcm = () => failure(429, undefined, { 'Retry-After': '3600' })
    if (kind === 'DOWN') await backend.cron()
    else await beat()
    backend.fcm = ok
    await nextCron(t, backend)
    t.mock.timers.setTime(NOW + 3600_000 - 1)
    if (kind === 'UP') await beat()
    await backend.cron()
    const title = `[${kind}] mini`
    assert.deepEqual(backend.sent.map((m) => m.data.title), [title])
    t.mock.timers.setTime(NOW + 3600_000)
    await backend.cron()
    await backend.cron()
    assert.deepEqual(backend.sent.map((m) => m.data.title), [title, title])
  })
}

test('途絶えと復帰を一部の端末にだけ送れたら、見回りで残りの端末だけに送り直す', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const backend = start(t, { devices: ['phone', 'tablet'] })
  backend.db.query('INSERT INTO heartbeats (machine, seen_at) VALUES (?, ?)', 'mini', NOW - 3600_000)
  for (const title of ['[DOWN] mini', '[UP] mini']) {
    backend.fcm = (m) => m.token === 'phone' ? failure(429) : ok(m)
    if (title.startsWith('[DOWN]')) await backend.cron()
    else await backend.post('/v1/heartbeat', { machine: 'mini' })
    backend.sent.length = 0
    backend.fcm = ok
    await nextCron(t, backend)
    await nextCron(t, backend)
    assert.deepEqual(backend.sent.map((m) => [m.token, m.data.title]), [['phone', title]])
  }
})

test('途絶えの送信が中断され、次の見回りで端末が無くても、登録されたら送り直す', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const backend = start(t, { devices: [] })
  backend.db.query('INSERT INTO heartbeats (machine, seen_at) VALUES (?, ?)', 'mini', NOW - 3600_000)
  const restore = intercept(backend, 'FROM devices', () => Promise.reject(new Error('D1')))
  await backend.cron()
  restore()
  await nextCron(t, backend)
  await backend.post('/v1/devices/register', { device_id: 'phone', fcm_token: 'phone' })
  await nextCron(t, backend)
  assert.deepEqual(backend.sent.map((m) => m.data.title), ['[DOWN] mini'])
})

test('一覧を取りに来なくても、見回りで期限切れの確認待ちを消し、送り直さない', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW })
  const backend = start(t)
  backend.fcm = () => failure(429)
  await backend.post('/v1/events', event('wait', NOW))
  await backend.settle()
  t.mock.timers.setTime(NOW + 8 * 24 * 3600_000)
  backend.fcm = ok
  await backend.cron()
  assert.equal(backend.sent.length, 1)
  assert.deepEqual(backend.db.query('SELECT session_id FROM sessions'), [])
})

test('移行前から未送信だった通知を、行に残るマシンとエージェントを付けて再送する', async (t) => {
  const backend = start(t)
  const data = { type: 'notify', kind: 'wait', session_id: 's', event_id: 'e', at: '1', title: 't', body: 'b', url: '' }
  backend.db.query(`INSERT INTO sessions (machine, agent, session_id, cwd, state, since, updated_at, unsent)
                    VALUES ('mini', 'codex', 's', '/x', 'waiting', 1, ?, ?)`, Date.now(), JSON.stringify({ data, not_before: 0 }))
  await backend.cron()
  assert.deepEqual(backend.sent.map((m) => m.data), [{ ...data, machine: 'mini', agent: 'codex' }])
})
