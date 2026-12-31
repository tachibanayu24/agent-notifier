import assert from 'node:assert/strict'
import { test } from 'node:test'
import { STILL_ASKING_MS, afterAnswer, afterTurn } from '../decide.mjs'

/** 目印の一覧の要素。`n` は書いた順 */
const wait = (n, extra = {}) => ({ actor: '', tool: 'Bash', message: `m${n}`, file: `${n}-1.json`, at: n, quiet: false, ...extra })
const none = () => false

test('答えが出て、待ちが残っていなければ再開とし、送れなかったときに戻す目印を付ける', () => {
  const restore = { actor: null, tool: '', resend: true, message: 'm1' }
  assert.deepEqual(afterAnswer({ taken: [wait(1)], left: [], idle: false }), { event: 'resume', restore })
  // 本体の手番が終わっていれば、待機に戻す
  assert.deepEqual(afterAnswer({ taken: [wait(1)], left: [], idle: true }), { event: 'stop', restore })
  // 答えのフックが動いているあいだに終わった手番を、実行中に戻さない（終わりは、本体のフックが送る）
  assert.equal(afterAnswer({ taken: [wait(1)], left: [], idle: false, ended: true }), null)
  // まだ知らせていない待ちと、送れなかった再開の目印は、待ちに数えない
  assert.equal(afterAnswer({ taken: [wait(1)], left: [wait(2, { quiet: true }), wait(3, { resend: true })], idle: false }).event, 'resume')
})

test('知らせていない待ちに答えが出たときと、答えが出たものが無いときは、何も送らない', () => {
  assert.equal(afterAnswer({ taken: [wait(1, { quiet: true })], left: [], idle: false }), null)
  assert.equal(afterAnswer({ taken: [], left: [], idle: false }), null)
})

test('通知に出ている待ちに答えが出たときだけ、残っている待ちの本文で出し直す', () => {
  assert.deepEqual(afterAnswer({ taken: [wait(2)], left: [wait(1)], idle: false }), {
    event: 'wait', message: 'm1', restore: { actor: null, tool: '', resend: true, message: 'm2' },
  })
  assert.equal(afterAnswer({ taken: [wait(1)], left: [wait(2)], idle: false }), null)
  assert.equal(afterAnswer({ taken: [wait(2)], left: [wait(1, { message: 'm2' })], idle: false }), null)
  // 外した順に関係なく、最後に知らせたもので見る
  assert.equal(afterAnswer({ taken: [wait(3), wait(1)], left: [wait(2)], idle: false }).message, 'm2')
})

const turn = (extra) => afterTurn({ event: 'stop', before: [], left: [], keeps: none, startedAt: 100, now: 200, message: '終わり', ...extra })

test('後に始まった本体の出来事があれば、フックが始まった時刻で送る', () => {
  // 送るのが遅れても、そのあとの手番の出来事を追い越さない。待ちを片付けたのが、次の入力だったときも同じ
  assert.deepEqual(turn({ superseded: true }), { event: 'stop', at: 100, message: '終わり' })
  assert.deepEqual(turn({ superseded: true, before: [wait(1)] }), { event: 'stop', at: 100, message: '終わり' })
  // その出来事が、待ちを残したので何も送っていなければ、こちらも送らない（送ると、答えの出ていない待ちが消える）
  assert.equal(turn({ superseded: true, before: [wait(1)], left: [wait(1)] }), null)
  // フックが動いているあいだにできた待ちも、追い越さない
  assert.deepEqual(turn({ left: [wait(1)] }), { event: 'stop', at: 100, message: '終わり' })
  assert.deepEqual(turn({ before: [wait(1, { quiet: true })] }), { event: 'stop', at: 200, message: '終わり' })
})

test('確認待ちを片付けた手番の始まりと終わりは、片付けたあとの時刻で送る', () => {
  // 並んで動く答えのフックが、先に送った再開より後に起きたことにする
  assert.deepEqual(turn({ before: [wait(1)] }), { event: 'stop', at: 200, message: '終わり' })
  assert.deepEqual(turn({ before: [wait(1)], keeps: () => true }), { event: 'stop', at: 200, message: '終わり' })
  assert.deepEqual(turn({ event: 'end', before: [wait(1)], left: [wait(2)] }), { event: 'end', at: 200, message: '終わり' })
})

test('続いている待ちがあれば、手番の始まりも終わりも送らず、片付けた待ちが通知に出ていたときだけ出し直す', () => {
  const [a, b] = [wait(1), wait(2)]
  assert.equal(turn({ before: [a], left: [a], keeps: () => true }), null)
  assert.deepEqual(turn({ before: [a, b], left: [a], keeps: (w) => w === a }), { event: 'wait', at: 200, message: 'm1' })
  // 片付けているあいだに、次の待ちができた。その待ちは、書いたフックが知らせる
  assert.equal(turn({ before: [a], left: [b] }), null)
})

test('答えを待たずに終わる質問では、すぐ終わった手番は送らず、作業を続けた手番の終わりで確認待ちを出し直す', () => {
  const ask = wait(1, { untilPrompt: true })
  const stop = (startedAt, message) => turn({ before: [ask], left: [ask], keeps: () => true, startedAt, message })
  assert.equal(stop(1 + STILL_ASKING_MS - 1, 'm'), null)
  assert.deepEqual(stop(1 + STILL_ASKING_MS, '仮定しました'), { event: 'wait', at: 200, message: '仮定しました' })
  assert.equal(stop(1 + STILL_ASKING_MS, null).message, 'm1')
})

test('残った待ちの本文が空でも通知を出し直し、送れなければ次のツールで送り直す', () => {
  const left = [wait(1, { message: null })]
  const first = afterAnswer({ taken: [wait(2)], left, idle: false })
  assert.equal(first?.event, 'wait')
  // 本文が無ければバックエンドが既定の文面を付ける
  assert.equal(first.message, null)
  assert.equal(first.restore.resend, true)
  const retry = afterAnswer({ taken: [wait(3, first.restore)], left, idle: false })
  assert.deepEqual(retry, first)
})

test('非同期質問の直後でも、あとから通知した許可待ちを片付けたら質問を出し直す', () => {
  const ask = wait(1, { untilPrompt: true })
  assert.deepEqual(turn({ before: [ask, wait(2)], left: [ask], keeps: (w) => w === ask }), { event: 'wait', at: 200, message: 'm1' })
})
