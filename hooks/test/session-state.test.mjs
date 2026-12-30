// セッションの状態の定義（session-state-cases.json）のとおりに、フックが出来事を送ることを確かめる。
// 同じ表を、状況ボード（別のリポジトリ）のテストも読む
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { eventFor } from '../agents/claude.mjs'

const { cases } = JSON.parse(readFileSync(new URL('./session-state-cases.json', import.meta.url), 'utf8'))

/** バックエンドが、出来事のあとに付ける状態（backend/src/events.ts の stateAfter）。送らなければ、前の状態のまま */
const STATE_AFTER = { prompt: 'working', wait: 'waiting', stop: 'idle' }

/** その状況になったときに、Claude Code がフックに渡す入力 */
function hookInput({ turn, background }) {
  const background_tasks = background.map((type) => ({ type, status: 'running' }))
  if (turn === 'running') return { hook_event_name: 'UserPromptSubmit', prompt: '続けて', background_tasks }
  if (turn === 'waiting') return { hook_event_name: 'Notification', notification_type: 'permission_prompt', background_tasks }
  return { hook_event_name: 'Stop', background_tasks }
}

for (const one of cases) {
  test(`状態の定義: ${one.name} → ${one.state}`, () => {
    // 手番の終わりの前は、実行中
    const before = one.turn === 'ended' ? 'working' : null
    const event = eventFor(hookInput(one), null)
    assert.equal(STATE_AFTER[event] ?? before, one.state)
  })
}
