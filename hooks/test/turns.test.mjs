import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { lastTurn, recordTurn } from '../turns.mjs'

let root
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-notifier-turns-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

test('最後に始まったフックの出来事だけを残す', () => {
  const dir = join(root, 's1')
  assert.deepEqual(lastTurn(dir), { event: null, at: 0 })
  recordTurn(dir, 'stop', 200)
  assert.deepEqual(lastTurn(dir), { event: 'stop', at: 200 })
  recordTurn(dir, 'prompt', 300)
  // 前の手番の終わりが遅れて動いても、いまの手番を止まったものにしない
  recordTurn(dir, 'stop', 250)
  assert.deepEqual(lastTurn(dir), { event: 'prompt', at: 300 })
  assert.equal(readdirSync(dir).length, 1)
})

test('書き残せなくても、フックを止めない', () => {
  writeFileSync(join(root, 'file'), '')
  recordTurn(join(root, 'file/s1'), 'stop', 100)
  assert.equal(lastTurn(join(root, 'file/s1')).at, 0)
})

test('セッションが終わったら、長いあいだ出来事の無いセッションの記録を消す', () => {
  recordTurn(join(root, 'old'), 'end', 1)
  utimesSync(join(root, 'old'), 0, 0)
  recordTurn(join(root, 'recent'), 'stop', 1)
  recordTurn(join(root, 's1'), 'end', 2)
  assert.deepEqual(readdirSync(root).sort(), ['recent', 's1'])
})
