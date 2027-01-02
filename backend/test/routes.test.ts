import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SessionRow } from '../src/sessions.ts'
import { failure, ok, start } from './worker.ts'

const MIN = 60_000
const wait = { machine: 'MacBook', agent: 'claude', session_id: 's1', event: 'wait', at: 10, cwd: '/x/factory', message: '許可が要ります' }
const usage = (used: number, updated_at?: number) => ({
  accounts: [{ name: 'claude', updated_at, windows: [{ label: '5h', used, resets_at: Date.now() + 60 * MIN }] }],
})

test('共有シークレットが無い、違うときは、何も読ませず、書かせない', async (t) => {
  const backend = start(t)
  const routes = [
    ['POST', '/v1/devices/register'], ['POST', '/v1/events'], ['POST', '/v1/help'], ['POST', '/v1/note'], ['GET', '/v1/sessions'],
    ['POST', '/v1/usage'], ['GET', '/v1/usage'], ['POST', '/v1/heartbeat'], ['DELETE', '/v1/heartbeat/mini'],
  ] as const
  for (const [method, path] of routes) {
    for (const authorization of [null, '', 'Bearer ', 'Bearer wrong', 's3cret', 'Basic s3cret']) {
      const got = await backend.request(method, path, method === 'POST' ? wait : undefined, authorization)
      assert.deepEqual(got, { status: 401, body: { error: 'unauthorized' } }, `${method} ${path} ${authorization}`)
    }
  }
  assert.deepEqual(backend.db.query('SELECT * FROM sessions'), [])
  assert.deepEqual(backend.sent, [])
})

test('生きているかの確認は、認証なしで答える', async (t) => {
  assert.equal((await start(t).request('GET', '/health', undefined, null)).status, 200)
})

test('形の合わない本文は 400 で断る', async (t) => {
  const backend = start(t)
  for (const path of ['/v1/devices/register', '/v1/events', '/v1/help', '/v1/note', '/v1/usage', '/v1/heartbeat']) {
    for (const body of ['not json', 'null', '{}']) assert.equal((await backend.post(path, body)).status, 400, `${path} ${body}`)
  }
})

test('一覧に、マシンを表す色を出す', async (t) => {
  const backend = start(t)
  await backend.post('/v1/events', { ...wait, machine_color: '#f5a9c8' })
  await backend.post('/v1/events', { ...wait, session_id: 's2', machine: 'mini' })
  const sessions = (await backend.get('/v1/sessions')).body.sessions as { session_id: string; machine_color: string | null }[]
  assert.deepEqual(Object.fromEntries(sessions.map((s) => [s.session_id, s.machine_color])), { s1: '#f5a9c8', s2: null })
})

test('確認待ちを、登録されているすべての端末へ送り、一覧に出す', async (t) => {
  const backend = start(t, { devices: ['phone', 'tablet'] })
  const got = await backend.post('/v1/events', wait)
  assert.deepEqual(got.body, { ok: true, state: 'waiting', applied: true, notified: true, pushed: 2 })
  assert.deepEqual(backend.sent.map((m) => m.token).sort(), ['phone', 'tablet'])
  assert.equal(backend.sent[0]?.data.title, '✋ [WAIT] factory')
  assert.deepEqual((await backend.get('/v1/sessions')).body.sessions.map((s: { session_id: string }) => s.session_id), ['s1'])
})

test('送り直された確認待ちは、通知を 2 回出さない', async (t) => {
  const backend = start(t)
  await backend.post('/v1/events', { ...wait, id: 'e1' })
  const again = await backend.post('/v1/events', { ...wait, id: 'e1' })
  assert.deepEqual([again.status, again.body.applied, again.body.notified], [200, false, false])
  assert.equal(backend.sent.length, 1)
})

test('呼んだ側が応答を待たずに切断しても、最後まで処理する', async (t) => {
  // フックは 4 秒で待つのをやめて送り直す。送り直しは重複として捨てるので、最初の処理が途中で止まると通知が失われる
  const backend = start(t)
  let answer = () => {}
  backend.fcm = () => new Promise((resolve) => (answer = () => resolve(Response.json({}))))
  const response = backend.post('/v1/events', wait)
  while (backend.sent.length === 0) await new Promise(setImmediate)
  assert.equal(backend.background.length, 1)
  answer()
  await Promise.all([response, ...backend.background])
})

test('端末が 1 台も無くても、出来事は反映する', async (t) => {
  const backend = start(t, { devices: [] })
  assert.deepEqual((await backend.post('/v1/events', wait)).body, { ok: true, state: 'waiting', applied: true, notified: true, pushed: 0 })
  assert.equal((await backend.get('/v1/sessions')).body.sessions.length, 1)
})

test('呼び出しは、届いた台数を答える（0 台なら、呼んだ側が失敗として扱う）', async (t) => {
  const help = { machine: 'mini', cwd: '/x', message: '許可が要ります' }
  assert.deepEqual((await start(t).post('/v1/help', help)).body, { ok: true, pushed: 1 })
  t.mock.restoreAll()
  assert.deepEqual((await start(t, { devices: [] }).post('/v1/help', help)).body, { ok: true, pushed: 0 })
})

test('知らせは、1 つずつ別のまとまりで、確認待ちと同じ目立たせ方で送る', async (t) => {
  const backend = start(t)
  const note = { machine: 'mini', session_id: 's1', cwd: '/x/factory', message: 'アップロードが終わりました' }
  assert.deepEqual((await backend.post('/v1/note', note)).body, { ok: true, pushed: 1 })
  assert.deepEqual((await backend.post('/v1/note', note)).body, { ok: true, pushed: 1 })
  const [first, second] = backend.sent.map((m) => m.data)
  assert.deepEqual([first?.kind, first?.title, first?.body], ['wait', '📣 [NOTE] factory', 'アップロードが終わりました'])
  assert.match(first?.session_id ?? '', /^note:[\w-]+$/)
  assert.notEqual(first?.session_id, second?.session_id)
  // セッションの状態は変えない
  assert.deepEqual(backend.db.query('SELECT * FROM sessions'), [])
})

test('FCM が無効と答えた端末だけを消す', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const backend = start(t, { devices: ['gone', 'busy', 'phone'] })
  backend.fcm = ({ token }) => (token === 'gone' ? failure(404, 'UNREGISTERED') : token === 'busy' ? failure(503) : Response.json({}))
  assert.equal((await backend.post('/v1/events', wait)).body.pushed, 1)
  assert.deepEqual(backend.db.query('SELECT id FROM devices ORDER BY id'), [{ id: 'busy' }, { id: 'phone' }])
})

test('同じトークンの端末を登録し直したら、古い行を残さない', async (t) => {
  const backend = start(t, { devices: [] })
  await backend.post('/v1/devices/register', { device_id: 'a', fcm_token: 'token', name: 'Pixel' })
  await backend.post('/v1/devices/register', { device_id: 'b', fcm_token: 'token', name: 'Pixel' })
  assert.deepEqual(backend.db.query('SELECT id, fcm_token FROM devices'), [{ id: 'b', fcm_token: 'token' }])
})

test('利用枠の通知は、1 台にも送れなければ、次に数字が届いたときに送り直す', async (t) => {
  const backend = start(t, { devices: [] })
  const body = usage(91)
  assert.deepEqual((await backend.post('/v1/usage', body)).body, { ok: true, changed: true, notified: 0 })
  await backend.post('/v1/devices/register', { device_id: 'phone', fcm_token: 'phone' })
  assert.deepEqual((await backend.post('/v1/usage', body)).body, { ok: true, changed: false, notified: 1 })
  assert.deepEqual((await backend.post('/v1/usage', body)).body, { ok: true, changed: false, notified: 0 })
  assert.deepEqual((await backend.get('/v1/usage')).body.accounts[0].windows[0].used, 91)
})

test('同時に届いた利用枠で、同じ通知を 2 回出さない', async (t) => {
  const backend = start(t)
  await backend.post('/v1/usage', usage(50))
  const got = await Promise.all([91, 92, 93].map((used) => backend.post('/v1/usage', usage(used))))
  assert.deepEqual(got.map((r) => r.status), [200, 200, 200])
  assert.deepEqual(backend.sent.map((m) => m.data.title), ['[90%] claude 5h'])
  assert.deepEqual(got.map((r) => r.body.notified).sort(), [0, 0, 1])
})

test('最初の利用枠が同時に届いても、同じ通知を 2 回出さない', async (t) => {
  const backend = start(t)
  await Promise.all([backend.post('/v1/usage', usage(91)), backend.post('/v1/usage', usage(92))])
  assert.equal(backend.sent.length, 1)
})

test('送っているあいだに次のしきい値に届いたら、送れなかった通知で、その記録を戻さない', async (t) => {
  const backend = start(t)
  let refuse = () => {}
  backend.fcm = () => new Promise((resolve) => (refuse = () => resolve(failure(503))))
  const first = backend.post('/v1/usage', usage(91))
  while (backend.sent.length === 0) await new Promise(setImmediate)
  backend.fcm = ok
  await backend.post('/v1/usage', usage(100))
  refuse()
  assert.equal((await first).body.notified, 0)
  await backend.post('/v1/usage', usage(100))
  assert.deepEqual(backend.sent.map((m) => m.data.title), ['[90%] claude 5h', '[100%] claude 5h'])
})

test('途絶えは、1 台にも送れなければ、次の見回りで送り直す', async (t) => {
  const backend = start(t, { devices: [] })
  const seenAt = Date.now() - 20 * MIN
  backend.db.query('INSERT INTO heartbeats (machine, seen_at) VALUES (?, ?)', 'mini', seenAt)
  await backend.cron()
  assert.deepEqual(backend.db.query('SELECT alerted_at FROM heartbeats'), [{ alerted_at: null }])
  await backend.post('/v1/devices/register', { device_id: 'phone', fcm_token: 'phone' })
  await backend.cron()
  await backend.cron()
  assert.deepEqual(backend.sent.map((m) => m.data.title), ['[DOWN] mini'])
})

test('途絶えを通知したマシンのハートビートが戻ったら、1 回だけ通知する', async (t) => {
  const backend = start(t)
  assert.deepEqual((await backend.post('/v1/heartbeat', { machine: 'mini' })).body, { ok: true, recovered: false })
  backend.db.query('UPDATE heartbeats SET seen_at = ?', Date.now() - 20 * MIN)
  await backend.cron()
  assert.deepEqual((await backend.post('/v1/heartbeat', { machine: 'mini' })).body, { ok: true, recovered: true })
  assert.deepEqual((await backend.post('/v1/heartbeat', { machine: 'mini' })).body, { ok: true, recovered: false })
  assert.deepEqual(backend.sent.map((m) => m.data.title), ['[DOWN] mini', '[UP] mini'])
})

/** ハートビートが途絶えてから、`ms` ミリ秒たったことにする */
const silence = (backend: ReturnType<typeof start>, ms: number) => backend.db.query('UPDATE heartbeats SET seen_at = ?', Date.now() - ms)
const beat = (backend: ReturnType<typeof start>) => backend.post('/v1/heartbeat', { machine: 'mini' })

test('復帰は、全端末で一時的に失敗したら、待ち時間が過ぎたあとのハートビートで送り直す', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const backend = start(t)
  await beat(backend)
  silence(backend, 3 * 60 * MIN)
  await backend.cron()
  backend.fcm = () => failure(503)
  assert.equal((await beat(backend)).body.recovered, true)
  assert.equal((await beat(backend)).body.recovered, false)
  assert.equal(backend.sent.length, 2)
  t.mock.timers.tick(10_000)
  await beat(backend)
  backend.fcm = ok
  t.mock.timers.tick(10_000)
  await beat(backend)
  await beat(backend)
  const [down, ...ups] = backend.sent.map((m) => m.data)
  assert.equal(down?.title, '[DOWN] mini')
  assert.equal(ups.length, 3)
  // 送り直しても、復帰した時刻と、途絶えていた長さは変わらない
  for (const up of ups) assert.deepEqual(up, ups[0])
  assert.equal(ups[0]?.body, 'ハートビートが 3 時間ぶりに届きました')
  assert.ok(Number(ups[0]?.at) >= Number(down?.at))
})

test('復帰を送れないまま、もう一度途絶えたら、復帰は送らない', async (t) => {
  const backend = start(t)
  await beat(backend)
  silence(backend, 20 * MIN)
  await backend.cron()
  backend.fcm = () => failure(503)
  await beat(backend)
  backend.fcm = ok
  silence(backend, 20 * MIN)
  await backend.cron()
  assert.deepEqual(backend.db.query('SELECT unsent FROM heartbeats'), [{ unsent: null }])
  assert.deepEqual(backend.sent.map((m) => m.data.title), ['[DOWN] mini', '[UP] mini', '[DOWN] mini'])
})

test('2 回目の途絶えも送れずに復帰したら、端末に残っている途絶えを消すために、前の復帰を送る', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const backend = start(t)
  await beat(backend)
  silence(backend, 20 * MIN)
  await backend.cron()
  backend.fcm = () => failure(503)
  await beat(backend)
  const firstUp = backend.sent.at(-1)?.data
  t.mock.timers.tick(20 * MIN)
  await backend.cron()
  backend.fcm = ok
  const before = backend.sent.length
  await beat(backend)
  assert.deepEqual(backend.sent.slice(before).map((m) => m.data), [firstUp])
})

test('見回りが重なっても、途絶えを 2 回通知しない', async (t) => {
  const backend = start(t)
  await beat(backend)
  silence(backend, 20 * MIN)
  await Promise.all([backend.cron(), backend.cron()])
  assert.deepEqual(backend.sent.map((m) => m.data.title), ['[DOWN] mini'])
  // 1 日ごとの再通知も同じ
  backend.db.query('UPDATE heartbeats SET alerted_at = ?', Date.now() - 25 * 60 * MIN)
  await Promise.all([backend.cron(), backend.cron()])
  assert.equal(backend.sent.length, 2)
})

test('同時に届いたハートビートで、復帰を 2 回通知しない', async (t) => {
  const backend = start(t)
  await beat(backend)
  silence(backend, 20 * MIN)
  await backend.cron()
  await Promise.all([beat(backend), beat(backend)])
  assert.deepEqual(backend.sent.map((m) => m.data.title), ['[DOWN] mini', '[UP] mini'])
})

test('見張りから外したマシンは、途絶えても通知しない', async (t) => {
  const backend = start(t)
  backend.db.query('INSERT INTO heartbeats (machine, seen_at) VALUES (?, 0)', 'mini')
  assert.deepEqual((await backend.request('DELETE', '/v1/heartbeat/mini')).body, { ok: true, removed: true })
  assert.deepEqual((await backend.request('DELETE', '/v1/heartbeat/mini')).body, { ok: true, removed: false })
  await backend.cron()
  assert.deepEqual(backend.sent, [])
})

test('時計が進んだマシンの出来事や生存一覧で、時計を直したあとの確認待ちを妨げない', async (t) => {
  const backend = start(t)
  const at = Date.now()
  const future = at + 60 * MIN
  const fast = await backend.post('/v1/events', { ...wait, event: 'start', at: future })
  const normal = await backend.post('/v1/events', { ...wait, at })
  assert.deepEqual([fast.status, normal.body.applied], [400, true])
  const list = await backend.post('/v1/events', { ...wait, session_id: 'other', at, alive_at: future, alive: { claude: [] } })
  assert.equal(list.status, 400)
  assert.equal((await backend.get('/v1/sessions')).body.sessions[0].state, 'waiting')
})

test('不正な ID の混じった生存一覧で、ほかのセッションを消さない', async (t) => {
  const backend = start(t)
  await backend.post('/v1/events', wait)
  await backend.post('/v1/events', { ...wait, event: 'prompt', at: 20, session_id: 'other', alive: { claude: ['s1:typo', 'other'], codex: [] } })
  assert.equal((await backend.get('/v1/sessions')).body.sessions.length, 2)
})

test('不正な生存一覧を除外したら、エージェント不明の行を残し、正常な一覧の行だけを照合する', async (t) => {
  const backend = start(t)
  const prompt = { ...wait, event: 'prompt' }
  await backend.post('/v1/events', { ...prompt, agent: null })
  await backend.post('/v1/events', { ...prompt, agent: null, session_id: 's2' })
  await backend.post('/v1/events', { ...prompt, agent: 'codex', session_id: 'gone' })
  await backend.post('/v1/events', { ...prompt, session_id: 'other', at: 20, alive: { claude: ['s1', 'bad:id'], codex: [] } })
  const sessions = (await backend.get('/v1/sessions')).body.sessions
  assert.deepEqual(sessions.map((s: { session_id: string }) => s.session_id).sort(), ['other', 's1', 's2'])
})

test('長すぎるマシン名を切って別のマシンとして登録しない', async (t) => {
  const backend = start(t)
  const machine = 'x'.repeat(81)
  for (const path of ['/v1/events', '/v1/help', '/v1/note', '/v1/heartbeat']) {
    assert.equal((await backend.post(path, { ...wait, machine })).status, 400, path)
  }
  assert.equal((await backend.request('DELETE', '/v1/heartbeat/' + machine)).status, 400)
  assert.deepEqual(backend.db.query('SELECT machine FROM heartbeats'), [])
  assert.equal((await backend.post('/v1/heartbeat', { machine: machine.slice(1) })).status, 200)
  assert.equal((await backend.request('DELETE', '/v1/heartbeat/' + machine.slice(1))).body.removed, true)
})

test('90% と 100% の通知が重なって両方とも送れなければ、次の 95% で通知する', async (t) => {
  const backend = start(t)
  let refuse = () => {}
  backend.fcm = () => new Promise((resolve) => (refuse = () => resolve(failure(400))))
  const first = backend.post('/v1/usage', usage(91))
  while (!backend.sent.length) await new Promise(setImmediate)
  const second = backend.post('/v1/usage', usage(100))
  const refuseFirst = refuse
  while (backend.sent.length < 2) await new Promise(setImmediate)
  refuseFirst()
  assert.equal((await first).body.notified, 0)
  refuse()
  assert.equal((await second).body.notified, 0)
  backend.fcm = ok
  assert.equal((await backend.post('/v1/usage', usage(95))).body.notified, 1)
})

test('利用枠の取得時刻が 1 分を超えて進んでいたら拒否し、時計を直したあとの 100% を通知する', async (t) => {
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  const backend = start(t)
  const fast = await backend.post('/v1/usage', usage(10, now + 24 * 60 * MIN))
  const normal = await backend.post('/v1/usage', usage(100, now))
  const saved = (await backend.get('/v1/usage')).body.accounts[0]
  assert.deepEqual([fast.status, saved.windows[0].used, normal.body.notified], [400, 100, 1])
  assert.equal((await backend.post('/v1/usage', usage(100, now + MIN))).status, 200)
  assert.equal((await backend.post('/v1/usage', usage(100, now + MIN + 1))).status, 400)
})

test('保存済みの利用枠の取得時刻が 1 日先でも、正常な更新で 100% を保存して通知する', async (t) => {
  const backend = start(t)
  const now = Date.now()
  const old = usage(10, now + 24 * 60 * MIN)
  backend.db.query('INSERT INTO usage (id, accounts, updated_at) VALUES (1, ?, ?)', JSON.stringify(old.accounts), now)
  const normal = await backend.post('/v1/usage', usage(100, now))
  const saved = (await backend.get('/v1/usage')).body.accounts[0]
  assert.deepEqual([saved.updated_at, saved.windows[0].used, normal.body.notified], [now, 100, 1])
})

test('リセット時刻の分からない枠に古い数字が届いても通知を繰り返さない', async (t) => {
  const backend = start(t)
  const post = (updated_at: number, used: number) =>
    backend.post('/v1/usage', { accounts: [{ name: 'claude', updated_at, windows: [{ label: '5h', used }] }] })
  await post(300, 91)
  await post(200, 10)
  const saved = (await backend.get('/v1/usage')).body.accounts[0]
  assert.deepEqual([saved.updated_at, (await post(330, 93)).body.notified], [300, 0])
  await Promise.all([post(500, 94), post(400, 95)])
  assert.equal((await backend.get('/v1/usage')).body.accounts[0].updated_at, 500)
})

test('同じミリ秒に続けて送る呼び出しと利用枠にも、端末で順序と再配信を見分けられる値を付ける', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const backend = start(t)
  for (const message of ['A', 'B']) await backend.post('/v1/help', { ...wait, message })
  for (const used of [91, 100]) await backend.post('/v1/usage', usage(used))
  for (const i of [0, 2]) {
    const first = backend.sent[i]!.data
    const second = backend.sent[i + 1]!.data
    assert.ok(first.event_id && second.event_id && first.event_id !== second.event_id)
    assert.ok(Number(second.at) > Number(first.at) || (first.at === second.at && Number(second.seq) > Number(first.seq)))
  }
})

test('同じセッション ID の一覧と通知をマシンとエージェントで分ける', async (t) => {
  const backend = start(t)
  for (const e of [wait, { ...wait, machine: 'mini' }, { ...wait, agent: 'codex' }]) {
    await backend.post('/v1/events', e)
  }
  await backend.post('/v1/events', { ...wait, event: 'resume', at: 20 })
  await backend.post('/v1/help', wait)
  const sessions = (await backend.get('/v1/sessions')).body.sessions
  assert.deepEqual(sessions.map((s: SessionRow) => [s.machine, s.agent, s.session_id, s.state]).sort(), [
    ['MacBook', 'claude', 's1', 'working'], ['MacBook', 'codex', 's1', 'waiting'], ['mini', 'claude', 's1', 'waiting'],
  ])
  assert.deepEqual(backend.sent.map(({ data: d }) => [d.machine, d.agent, d.session_id, d.kind ?? d.state]), [
    ['MacBook', 'claude', 's1', 'wait'], ['mini', 'claude', 's1', 'wait'], ['MacBook', 'codex', 's1', 'wait'],
    ['MacBook', 'claude', 's1', 'working'], ['MacBook', 'claude', 's1', 'help'],
  ])
})

test('マシンやエージェントの無い出来事は、分かっている送信元の行を変えない', async (t) => {
  const backend = start(t)
  for (const machine of ['MacBook', undefined]) {
    for (const agent of ['claude', undefined]) {
      const body = { ...wait, machine, agent }
      assert.equal((await backend.post('/v1/events', body)).status, 200)
      assert.equal((await backend.post('/v1/events', body)).body.applied, false)
    }
  }
  await backend.post('/v1/events', { session_id: 's1', cwd: '/x', event: 'end', at: 20 })
  assert.deepEqual((await backend.get('/v1/sessions')).body.sessions.map((s: SessionRow) => [s.machine, s.agent]).sort(),
    [['', 'claude'], ['MacBook', null], ['MacBook', 'claude']])
  assert.deepEqual(backend.sent.map(({ data }) => [data.machine, data.agent ?? null]),
    [['MacBook', 'claude'], ['MacBook', null], ['', 'claude'], ['', null], ['', null]])
})

test('一覧と削除は共通表の生存期限を使う', async (t) => {
  const cases = JSON.parse(readFileSync(new URL('../../hooks/test/retention-cases.json', import.meta.url), 'utf8'))
  const backend = start(t, { devices: [] })
  const at = Date.now()
  let now = at
  t.mock.method(Date, 'now', () => now)
  await backend.post('/v1/events', { ...wait, at })
  for (const row of cases) {
    now = at + row.seconds * 1000
    assert.equal((await backend.get('/v1/sessions')).body.sessions.length, Number(row.alive))
    await Promise.all(backend.background)
    assert.equal(backend.db.query('SELECT * FROM sessions').length, Number(row.alive))
  }
})
