import assert from 'node:assert/strict'
import { test } from 'node:test'
import { messageOf, notifyData, syncData } from '../src/messages.ts'
import type { Notification } from '../src/notification.ts'

const origin = { id: 'e1', at: 5 }

test('通知は、寝ている端末も起こす優先度で、出来事の時刻と ID を付けて送る', () => {
  const wait: Notification = { kind: 'wait', title: '✋ [WAIT] W', body: 'b', url: '', session_id: 's1' }
  assert.deepEqual(messageOf(notifyData(wait, origin)), { data: { type: 'notify', ...wait, at: '5', event_id: 'e1' }, priority: 'high' })
})

test('状態の知らせは、端末を起こさない優先度で送る', () => {
  assert.deepEqual(messageOf(syncData({ session_id: 's1', machine: 'mini', agent: null }, 'ended', origin)), { data: { type: 'sync', machine: 'mini', session_id: 's1', state: 'ended', at: '5', event_id: 'e1' }, priority: 'normal' })
})
