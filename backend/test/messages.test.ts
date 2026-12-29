import assert from 'node:assert/strict'
import { test } from 'node:test'
import { joinWithin, messagesFor } from '../src/messages.ts'
import type { Notification } from '../src/notification.ts'

const event = { session_id: 's1', at: 5 }
/** FCM が数える、data の大きさ（バイト） */
const dataSize = (data: Record<string, string>) => Buffer.byteLength(Object.entries(data).flat().join(''))
const wait: Notification = { kind: 'wait', title: '✋ [WAIT] W', body: 'b', url: '', session_id: 's1' }
const result = (extra: object = {}) => ({ state: 'waiting' as const, applied: true, changed: true, clearsNotice: false, ended: [] as string[], ...extra })

test('通知は、寝ている端末も起こす優先度で、出来事の時刻を付けて送る', () => {
  assert.deepEqual(messagesFor(event, result(), wait, 100), [{ data: { type: 'notify', ...wait, at: '5' }, priority: 'high' }])
})

test('通知の無い出来事は、状態が変わったときだけ知らせる', () => {
  assert.deepEqual(messagesFor(event, result({ state: 'working' }), null, 100), [
    { data: { type: 'sync', session_id: 's1', state: 'working', at: '5' }, priority: 'normal', collapsible: true },
  ])
  assert.deepEqual(messagesFor(event, result({ changed: false }), null, 100), [])
  assert.equal(messagesFor(event, result({ state: null, ended: ['s1'] }), null, 100)[0].data.state, 'ended')
  // 時刻の無い出来事（古いフック）は、届いた時刻を使う
  assert.equal(messagesFor({ session_id: 's1', at: null }, result(), null, 100)[0].data.at, '100')
})

test('端末に出ている通知を消す知らせは、まとめない', () => {
  assert.equal(messagesFor(event, result({ state: 'working', clearsNotice: true }), null, 100)[0].collapsible, undefined)
  const many = Array.from({ length: 300 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
  for (const message of messagesFor(event, result({ state: 'working', ended: many }), null, 100)) assert.equal(message.collapsible, undefined)
  assert.equal(messagesFor(event, result(), wait, 100)[0].collapsible, undefined)
})

test('反映しなかった出来事でも、一覧から消えたセッションは知らせる', () => {
  assert.deepEqual(messagesFor(event, { state: null, applied: false, changed: true, clearsNotice: false, ended: ['x'] }, null, 100), [
    { data: { type: 'sync', session_id: 's1', state: 'unchanged', at: '5', ended: 'x' }, priority: 'normal' },
  ])
})

test('消えたセッションが多いときは、FCM の上限に収まるように分ける', () => {
  const ended = Array.from({ length: 300 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
  const messages = messagesFor(event, result({ ended }), null, 100)
  assert.ok(messages.length > 1)
  for (const message of messages) assert.ok(dataSize(message.data) <= 4000, String(dataSize(message.data)))
  assert.deepEqual(messages.flatMap((m) => m.data.ended.split(',')), ended)
  assert.deepEqual(messages.slice(1).map((m) => [m.data.type, m.data.state]), messages.slice(1).map(() => ['sync', 'unchanged']))
})

test('消えたセッションは通知に載せない（通知が用済みになっても伝わるように）', () => {
  // 上限いっぱいの題、本文、URL、ID（日本語は 1 文字 3 バイト）
  const big: Notification = { kind: 'wait', title: 'あ'.repeat(210), body: 'あ'.repeat(300), url: `https://${'a'.repeat(492)}`, session_id: 'あ'.repeat(200) }
  const ended = Array.from({ length: 5 }, (_, i) => `${i}`.repeat(200))
  const messages = messagesFor({ session_id: big.session_id, at: 5 }, result({ ended }), big, 100)
  for (const message of messages) assert.ok(dataSize(message.data) <= 4000, String(dataSize(message.data)))
  assert.equal(messages[0].data.type, 'notify')
  assert.deepEqual(messages.flatMap((m) => (m.data.ended ?? '').split(',').filter(Boolean)), ended)
})

test('ID をバイト数で分ける', () => {
  assert.deepEqual(joinWithin(['aa', 'bb', 'cc'], 5), ['aa,bb', 'cc'])
  assert.deepEqual(joinWithin(['ああ', 'い'], 9), ['ああ', 'い'])
  assert.deepEqual(joinWithin([], 5), [])
})
