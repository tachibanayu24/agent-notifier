import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isPermanentlyInvalidToken, retryAfterMs } from '../src/fcm.ts'

const body = (status: string, errorCode?: string, message = '') =>
  JSON.stringify({ error: { status, message, details: errorCode ? [{ errorCode }] : [] } })

test('取り消されたトークンは、もう使えないものとして扱う', () => {
  assert.equal(isPermanentlyInvalidToken(404, body('NOT_FOUND', 'UNREGISTERED')), true)
  assert.equal(isPermanentlyInvalidToken(400, body('INVALID_ARGUMENT', 'UNREGISTERED')), true)
})

test('トークンの形が正しくないと言われたときも、使えないものとして扱う', () => {
  const message = 'The registration token is not a valid FCM registration token'
  assert.equal(isPermanentlyInvalidToken(400, body('INVALID_ARGUMENT', 'INVALID_ARGUMENT', message)), true)
})

test('本文が大きすぎるなど、送る内容の不備では、端末を消さない', () => {
  const message = 'Android message is too big'
  assert.equal(isPermanentlyInvalidToken(400, body('INVALID_ARGUMENT', 'INVALID_ARGUMENT', message)), false)
  assert.equal(isPermanentlyInvalidToken(400, 'not json'), false)
})

test('送り先の設定の誤りで返る 404 では、端末を消さない', () => {
  assert.equal(isPermanentlyInvalidToken(404, body('NOT_FOUND')), false)
  assert.equal(isPermanentlyInvalidToken(404, '<html>not found</html>'), false)
})

test('一時的な失敗では、端末を消さない', () => {
  assert.equal(isPermanentlyInvalidToken(500, body('INTERNAL')), false)
  assert.equal(isPermanentlyInvalidToken(429, body('RESOURCE_EXHAUSTED')), false)
})

test('送り直すまでに空ける長さは、FCM の指定に従い、10 秒より短くしない', () => {
  const now = Date.parse('2026-12-29T00:00:00Z')
  assert.equal(retryAfterMs(503, null, now), 10_000)
  assert.equal(retryAfterMs(429, null, now), 60_000)
  assert.equal(retryAfterMs(429, '12', now), 12_000)
  assert.equal(retryAfterMs(503, '0', now), 10_000)
  assert.equal(retryAfterMs(503, 'Tue, 29 Dec 2026 00:02:00 GMT', now), 120_000)
  assert.equal(retryAfterMs(429, 'soon', now), 60_000)
})
