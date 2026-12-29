import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { HookEvent } from '../src/events.ts'
import { applyEvent, isLatest, keepUnsent, sweep, type Applied, type Database } from '../src/sessions.ts'
import { memoryDatabase } from './database.ts'

/** セッションの行をまとめて読める、メモリ上の D1 */
function database(): Database & { rows(): { session_id: string; state: string; agent: string | null; workspace: string | null }[] } {
  const db = memoryDatabase()
  return { ...db, rows: () => db.query('SELECT session_id, state, agent, workspace FROM sessions ORDER BY session_id') as never }
}

const event = (session_id: string, name: HookEvent['event'], at: number, extra: Partial<HookEvent> = {}): HookEvent => ({
  id: null, machine: 'MacBook', agent: 'claude', session_id, event: name, at, cwd: '/x', workspace: 'W', name: null, url: null,
  message: null, turn_seconds: null, alive: null, ...extra,
})
/** 送り直しのテストのために、ID を付けた出来事 */
const withId = (id: string, e: HookEvent): HookEvent => ({ ...e, id })
const withoutId = ({ id: _, ...rest }: Applied) => rest
const states = (db: ReturnType<typeof database>) => Object.fromEntries(db.rows().map((r) => [r.session_id, r.state]))

test('出来事で、セッションの行を作り、状態を変え、終わったら消す', async () => {
  const db = database()
  assert.deepEqual(withoutId(await applyEvent(db, event('a', 'start', 1), 100)), { state: 'idle', applied: true, changed: true, clearsNotice: false, ended: [] })
  assert.equal((await applyEvent(db, event('a', 'prompt', 2), 100)).state, 'working')
  assert.equal((await applyEvent(db, event('a', 'wait', 3), 100)).state, 'waiting')
  assert.equal((await applyEvent(db, event('a', 'resume', 4), 100)).state, 'working')
  assert.deepEqual(db.rows(), [{ session_id: 'a', state: 'working', agent: 'claude', workspace: 'W' }])
  assert.deepEqual(withoutId(await applyEvent(db, event('a', 'end', 5), 100)), { state: null, applied: true, changed: true, clearsNotice: false, ended: ['a'] })
  assert.deepEqual(db.rows(), [])
})

test('同じ内容の出来事は、変わっていないと答える', async () => {
  const db = database()
  await applyEvent(db, event('a', 'prompt', 1), 100)
  assert.equal((await applyEvent(db, event('a', 'prompt', 2), 100)).changed, false)
  assert.equal((await applyEvent(db, event('a', 'prompt', 3, { workspace: 'W2' }), 100)).changed, true)
  assert.equal((await applyEvent(db, event('a', 'prompt', 4, { cwd: '/y' }), 100)).changed, true)
})

test('遅れて届いた古い出来事は反映しない', async () => {
  const db = database()
  await applyEvent(db, event('a', 'prompt', 10), 100)
  // 確認待ち（cmux に聞いていて遅れた）より先に、承認のあとの再開が届いた
  assert.equal((await applyEvent(db, event('a', 'resume', 30), 100)).applied, true)
  assert.deepEqual(withoutId(await applyEvent(db, event('a', 'wait', 20), 100)), { state: null, applied: false, changed: false, clearsNotice: false, ended: [] })
  assert.deepEqual(states(db), { a: 'working' })
})

test('終わったセッションを、遅れて届いた再開で作り直さない', async () => {
  const db = database()
  await applyEvent(db, event('a', 'wait', 10), 100)
  await applyEvent(db, event('a', 'end', 30), 100)
  assert.equal((await applyEvent(db, event('a', 'resume', 20), 100)).applied, false)
  assert.equal((await applyEvent(db, event('a', 'resume', 40), 100)).applied, false)
  assert.deepEqual(db.rows(), [])
})

test('終わったセッションを、終わりより前に起きた出来事で作り直さない', async () => {
  const db = database()
  await applyEvent(db, event('a', 'prompt', 10), 100)
  await applyEvent(db, event('a', 'end', 30), 100)
  for (const name of ['wait', 'stop', 'prompt', 'start'] as const) {
    assert.equal((await applyEvent(db, event('a', name, 20), 100)).applied, false, name)
  }
  assert.deepEqual(db.rows(), [])
  // 同じ ID で再開したセッション（終わりより後の出来事）は、作り直す
  assert.equal((await applyEvent(db, event('a', 'start', 40), 100)).applied, true)
  assert.deepEqual(states(db), { a: 'idle' })
})

test('生きているセッションの一覧で消したセッションを、それより前に起きた出来事で作り直さない', async () => {
  const db = database()
  await applyEvent(db, event('a', 'prompt', 1), 100)
  assert.deepEqual((await applyEvent(db, event('b', 'prompt', 6, { alive: { claude: ['b'] } }), 100)).ended, ['a'])
  assert.equal((await applyEvent(db, event('a', 'wait', 4), 100)).applied, false)
  assert.deepEqual(states(db), { b: 'working' })
  // 一覧のほうが間違っていて、そのあとに出来事が届いたら、作り直す
  assert.equal((await applyEvent(db, event('a', 'wait', 7), 100)).applied, true)
})

test('行の無いセッションに再開が先に届いたら、その前の確認待ちを反映しない', async () => {
  // 開始と入力を送れなかったセッションで、確認待ち（cmux に聞いていて遅れた）より先に再開が届いた
  const db = database()
  assert.equal((await applyEvent(db, event('a', 'resume', 9), 100)).applied, false)
  assert.equal((await applyEvent(db, event('a', 'wait', 8), 100)).applied, false)
  assert.deepEqual(db.rows(), [])
  assert.equal((await applyEvent(db, event('a', 'wait', 10), 100)).applied, true)
})

test('送り直された同じ出来事は、反映しない', async () => {
  // フックは、応答を受け取れなかった出来事を送り直す。確認待ちの通知を 2 回出さない
  const db = database()
  await applyEvent(db, event('a', 'prompt', 1), 100)
  assert.equal((await applyEvent(db, event('a', 'wait', 2), 100)).applied, true)
  assert.deepEqual(withoutId(await applyEvent(db, event('a', 'wait', 2), 100)), { state: null, applied: false, changed: false, clearsNotice: false, ended: [] })
  assert.deepEqual(states(db), { a: 'waiting' })
  // 終わりの送り直しも同じ
  assert.equal((await applyEvent(db, event('a', 'end', 3), 100)).applied, true)
  assert.equal((await applyEvent(db, event('a', 'end', 3), 100)).applied, false)
})

test('ID の付いた出来事は、ID が同じときだけ送り直しとみなす', async () => {
  const db = database()
  assert.equal((await applyEvent(db, withId('e1', event('a', 'wait', 2)), 100)).applied, true)
  assert.deepEqual(withoutId(await applyEvent(db, withId('e1', event('a', 'wait', 2)), 200)), { state: null, applied: false, changed: false, clearsNotice: false, ended: [] })
  // 並んで動くフックは、同じミリ秒に別の確認待ちを送ることがある
  assert.equal((await applyEvent(db, withId('e2', event('a', 'wait', 2)), 100)).applied, true)
  // 再開も、ID を残す
  assert.equal((await applyEvent(db, withId('e3', event('a', 'resume', 3)), 100)).applied, true)
  assert.equal((await applyEvent(db, withId('e3', event('a', 'resume', 3)), 100)).applied, false)
})

test('時刻の無い出来事も、ID があれば送り直しを見分ける', async () => {
  const db = database()
  const wait = withId('e1', event('a', 'wait', 0, { at: null }))
  assert.equal((await applyEvent(db, wait, 100)).applied, true)
  assert.equal((await applyEvent(db, wait, 200)).applied, false)
  // 送り直しの届いた時刻で、そのあいだに起きた出来事を古いものとして捨てない
  assert.equal((await applyEvent(db, withId('e2', event('a', 'resume', 150)), 200)).applied, true)
})

test('確認待ちと失敗のあとの出来事は、端末に残っている通知を用済みにする', async () => {
  const db = database()
  const clears = async (name: HookEvent['event'], at: number) => {
    const got = await applyEvent(db, event('a', name, at), 100)
    return [got.clearsNotice, got.changed]
  }
  assert.deepEqual(await clears('prompt', 1), [false, true])
  assert.deepEqual(await clears('wait', 2), [false, true])
  assert.deepEqual(await clears('resume', 3), [true, true])
  assert.deepEqual(await clears('stop', 4), [false, true])
  assert.deepEqual(await clears('fail', 5), [false, false])
  // 失敗のあとの開始は、待機のまま変わらないが、失敗の通知は用済みになる
  assert.deepEqual(await clears('start', 6), [true, true])
  assert.deepEqual(await clears('prompt', 7), [false, true])
  await applyEvent(db, event('a', 'wait', 8), 100)
  // 反映しなかった出来事は、何も用済みにしない
  assert.deepEqual(await clears('resume', 7), [false, false])
})

test('送れなかった通知は、次の出来事を反映するまで残す', async () => {
  const db = memoryDatabase()
  const unsent = () => db.query('SELECT unsent FROM sessions')[0]?.unsent
  const data = { type: 'notify', session_id: 'a', at: '2' }
  await applyEvent(db, withId('e2', event('a', 'wait', 2)), 100)
  assert.equal(await isLatest(db, 'a', 'e2'), true)
  await keepUnsent(db, 'a', 'e2', { data, not_before: 5 })
  assert.deepEqual(JSON.parse(unsent()), { data, not_before: 5 })
  // 送り直された同じ出来事では消えない
  await applyEvent(db, withId('e2', event('a', 'wait', 2)), 100)
  assert.deepEqual(JSON.parse(unsent()), { data, not_before: 5 })
  await applyEvent(db, withId('e3', event('a', 'resume', 3)), 100)
  assert.equal(unsent(), null)
  // 送り直しているあいだに答えが出ていたら、残さない
  assert.equal(await isLatest(db, 'a', 'e2'), false)
  await keepUnsent(db, 'a', 'e2', { data, not_before: 5 })
  assert.equal(unsent(), null)
})

test('終わったセッションの記録は、1 日たったら消す', async () => {
  const db = database()
  const DAY = 24 * 3600 * 1000
  await applyEvent(db, event('a', 'end', 30), 100)
  await sweep(db, 30 + DAY - 1, 7 * DAY)
  assert.equal((await applyEvent(db, event('a', 'wait', 20), 100)).applied, false)
  await sweep(db, 30 + DAY + 1, 7 * DAY)
  assert.equal((await applyEvent(db, event('a', 'wait', 20), 100)).applied, true)
})

test('古い終了の出来事では、行を消さない', async () => {
  const db = database()
  await applyEvent(db, event('a', 'prompt', 30), 100)
  assert.deepEqual((await applyEvent(db, event('a', 'end', 20), 100)).ended, [])
  assert.deepEqual(states(db), { a: 'working' })
})

test('生きているセッションの一覧に無い行を、一覧のあるエージェントについてだけ消す', async () => {
  const db = database()
  await applyEvent(db, event('claude-dead', 'prompt', 1), 100)
  await applyEvent(db, event('claude-live', 'prompt', 2), 100)
  await applyEvent(db, event('codex-dead', 'wait', 3, { agent: 'codex' }), 100)
  await applyEvent(db, event('other-machine', 'prompt', 4, { machine: 'mini' }), 100)
  // Claude Code の一覧しか分からない（Codex の一覧は読めなかった）
  const first = await applyEvent(db, event('claude-new', 'start', 10, { alive: { claude: ['claude-live', 'claude-new'] } }), 100)
  assert.deepEqual(first.ended, ['claude-dead'])
  assert.deepEqual(Object.keys(states(db)), ['claude-live', 'claude-new', 'codex-dead', 'other-machine'])
  // Codex だけのマシンでも、Codex の落ちたセッションを消せる
  const second = await applyEvent(db, event('codex-new', 'start', 11, { agent: 'codex', alive: { codex: ['codex-new'] } }), 100)
  assert.deepEqual(second.ended, ['codex-dead'])
  assert.deepEqual(Object.keys(states(db)), ['claude-live', 'claude-new', 'codex-new', 'other-machine'])
})

test('一覧を取ったあとに出来事が届いたセッションは、一覧に無くても消さない', async () => {
  const db = database()
  await applyEvent(db, event('a', 'prompt', 10), 100)
  // b が始まる前に取った一覧が、b の開始より遅れて届いた
  await applyEvent(db, event('b', 'start', 30), 100)
  const late = await applyEvent(db, event('a', 'stop', 20, { alive: { claude: ['a'] } }), 100)
  assert.deepEqual(late.ended, [])
  assert.deepEqual(states(db), { a: 'idle', b: 'idle' })
})

test('終了の出来事に付いた一覧に、終わるセッション自身が入っていても消える', async () => {
  const db = database()
  await applyEvent(db, event('a', 'prompt', 10), 100)
  assert.deepEqual((await applyEvent(db, event('a', 'end', 20, { alive: { claude: ['a'] } }), 100)).ended, ['a'])
})

test('エージェントを送らない古いフックが作った行は、どの一覧にも無ければ消す', async () => {
  const db = database()
  await applyEvent(db, event('old-dead', 'prompt', 1, { agent: null }), 100)
  await applyEvent(db, event('old-live', 'prompt', 2, { agent: null }), 100)
  const got = await applyEvent(db, event('new', 'start', 10, { alive: { claude: ['new', 'old-live'], codex: [] } }), 100)
  assert.deepEqual(got.ended, ['old-dead'])
})

test('生きているセッションが多くても、1 回で反映できる', async () => {
  const db = database()
  const alive = Array.from({ length: 500 }, (_, i) => `s${i}`)
  assert.equal((await applyEvent(db, event('s0', 'start', 10, { alive: { claude: alive } }), 100)).applied, true)
})

test('急いで送った出来事にワークスペースの名前が無くても、前の名前を残す', async () => {
  const db = database()
  await applyEvent(db, event('a', 'prompt', 10), 100)
  const got = await applyEvent(db, event('a', 'stop', 20, { workspace: null }), 100)
  assert.equal(got.changed, true)
  assert.deepEqual(db.rows(), [{ session_id: 'a', state: 'idle', agent: 'claude', workspace: 'W' }])
})

test('時刻を送らない出来事は、届いた時刻で反映する', async () => {
  const db = database()
  assert.equal((await applyEvent(db, event('a', 'prompt', 0, { at: null }), 100)).applied, true)
  assert.equal((await applyEvent(db, event('a', 'stop', 0, { at: null }), 200)).applied, true)
  assert.deepEqual(states(db), { a: 'idle' })
})
