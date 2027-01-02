import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { machineCache, waitingDir } from '../lib.mjs'
import { recordTurn } from '../turns.mjs'
import { agy, eventFor, isHeadless, isServer, lastMessage, messageFor, normalize, turnSeconds } from '../agents/agy.mjs'
import { AGENTS } from '../agents/index.mjs'

const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', 'agent-notifier-hook.mjs')
const NOW = Date.parse('2026-12-29T05:20:00Z')

let tmp
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'agent-notifier-agy-'))
})
// 実行のたびに一時ディレクトリを残すと、node のコピーなどでディスクが埋まる
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function transcript(...steps) {
  const path = join(tmp, 'transcript.jsonl')
  writeFileSync(path, steps.map((s) => JSON.stringify(s)).join('\n') + '\n')
  return path
}
const user = (created_at) => ({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at, content: '<USER_REQUEST>直して</USER_REQUEST>' })
const said = (content) => ({ type: 'PLANNER_RESPONSE', source: 'MODEL', content })
// Antigravity 1.6.0 の実際の入力と同じ形
const raw = (hookEventName, extra = {}) => ({
  hookEventName,
  conversationId: 'c1',
  rootConversationId: 'c1',
  cwd: '/work/app',
  workspacePaths: ['/work/app'],
  transcriptPath: join(tmp, 'transcript.jsonl'),
  ...extra,
})
const of = (hookEventName, extra = {}, waiting = null) => eventFor(normalize(raw(hookEventName, extra)), waiting)
const question = { toolCall: { id: 't1', name: 'ask_question', args: { questions: [{ question: 'A と B のどちらにしますか', options: ['A', 'B'] }] } } }

test('一覧に入っている', () => {
  assert.equal(AGENTS.agy, agy)
})

test('入力の項目の名前を、ほかのエージェントとそろえる', () => {
  const input = normalize(raw('PreToolUse', question))
  assert.equal(input.session_id, 'c1')
  assert.equal(input.hook_event_name, 'PreToolUse')
  assert.equal(input.tool_name, 'ask_question')
  assert.equal(input.cwd, '/work/app')
  assert.equal(input.agent_id, undefined)
})

test('サブエージェントの会話は、親の会話のセッションの中の出来事にする', () => {
  const input = normalize(raw('PreToolUse', { ...question, conversationId: 'sub1' }))
  assert.equal(input.session_id, 'c1')
  assert.equal(input.agent_id, 'sub1')
})

test('作業ディレクトリが空の会話では、ワークスペースの先頭を使う', () => {
  assert.equal(normalize(raw('Stop', { cwd: '' })).cwd, '/work/app')
})

test('フックの種類ごとに、送る出来事が決まる', () => {
  assert.equal(of('SessionStart'), 'start')
  assert.equal(of('PreInvocation', { invocationNum: 0 }), 'prompt')
  assert.equal(of('PreInvocation', { invocationNum: 1 }), null)
  assert.equal(of('PostInvocation', { invocationNum: 0 }), null)
  assert.equal(of('PreToolUse', question), 'wait')
  assert.equal(of('PreToolUse', { toolCall: { name: 'run_command', args: {} } }), null)
  assert.equal(of('Stop', { terminationReason: 'NO_TOOL_CALL' }), 'stop')
  assert.equal(of('Stop', { terminationReason: 'ERROR', error: 'quota exceeded' }), 'fail')
  // 上限に達して打ち切られた手番を、完了として知らせない
  for (const reason of ['MAX_INVOCATIONS', 'MAX_FORCED_INVOCATIONS', 'MAX_TOKEN_BUDGET_EXCEEDED']) assert.equal(of('Stop', { terminationReason: reason }), 'fail')
  assert.equal(of('Stop', { terminationReason: 'USER_CANCELED' }), 'stop')
  assert.equal(messageFor(normalize(raw('Stop', { terminationReason: 'MAX_INVOCATIONS', error: '' })), 'fail'), 'MAX_INVOCATIONS')
})

test('質問に答えが出たら、再開とする', () => {
  const waiting = [{ actor: '', tool: 'ask_question' }]
  assert.equal(of('PostToolUse', question, waiting), 'resume')
  assert.equal(of('PostToolUse', { toolCall: { name: 'run_command', args: {} } }, waiting), null)
  assert.equal(of('PostToolUse', question, null), null)
})

test('通知の本文は、質問、最後の発言、エラーの文面', () => {
  transcript(user('2026-12-29T05:10:00Z'), said('調べます'), { type: 'RUN_COMMAND' }, said('直しました'))
  assert.equal(messageFor(normalize(raw('PreToolUse', question)), 'wait'), 'A と B のどちらにしますか')
  assert.equal(messageFor(normalize(raw('Stop')), 'stop'), '直しました')
  assert.equal(messageFor(normalize(raw('Stop', { error: 'quota exceeded' })), 'fail'), 'quota exceeded')
  assert.equal(messageFor(normalize(raw('PreInvocation')), 'prompt'), null)
})

test('前の手番の発言を、この手番の最後の発言にしない', () => {
  assert.equal(lastMessage(transcript(user('2026-12-29T05:00:00Z'), said('前の手番'), user('2026-12-29T05:10:00Z'))), null)
  assert.equal(lastMessage(join(tmp, 'none.jsonl')), null)
})

test('手番にかかった秒数は、最後の本人の入力から数える', () => {
  const transcript_path = transcript(user('2026-12-29T05:00:00Z'), said('前'), user('2026-12-29T05:18:30Z'), said('後'))
  assert.equal(turnSeconds({ transcript_path }, NOW), 90)
  assert.equal(turnSeconds({ transcript_path: join(tmp, 'none.jsonl') }, NOW), null)
  assert.equal(turnSeconds({ transcript_path: transcript(user('いつか')) }, NOW), null)
})

test('共有サーバーのプロセスを、コマンドラインで見分ける', () => {
  // `agy server start` が起動するプロセス（1.6.5 の実物）
  assert.ok(isServer('/Users/me/.local/bin/agy --log-file=/Users/me/.gemini/antigravity-cli/daemon/cli-server.log server run'))
  assert.ok(isServer('agy server run'))
  assert.ok(!isServer('/Users/me/.local/bin/agy'))
  assert.ok(!isServer('agy --server'))
  // `ps` の出力には引用符が残らない。指示の文の中の `server run` を拾わない
  assert.ok(!isServer('agy -i agy server run を説明して'))
  assert.ok(!isServer('agy -i explain agy server run'))
  assert.ok(!isServer('agy --prompt-interactive=explain server run'))
  assert.ok(!isServer('agy server run --help を説明して'))
  assert.ok(!isServer(''))
})

test('1 回の指示を実行して終わる起動を見分ける', () => {
  assert.ok(isHeadless('/Users/me/.local/bin/agy -p 直して'))
  assert.ok(isHeadless('agy --print 直して --output-format json'))
  assert.ok(isHeadless('agy --prompt=直して'))
  assert.ok(!isHeadless('agy'))
  assert.ok(!isHeadless('agy -i 直して'))
  assert.ok(!isHeadless('agy --prompt-interactive 直して'))
  assert.ok(!isHeadless('agy --conversation=c1'))
  // 指示の文の中のオプションを、起動のしかたとして拾わない
  assert.ok(!isHeadless('agy -i mkdir -p foo の意味を説明して'))
  assert.ok(isHeadless('agy -p agy -i の意味を説明して'))
})

async function setup(t) {
  const received = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      received.push(JSON.parse(body))
      res.end('{"ok":true}')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  mkdirSync(join(tmp, '.config/agent-notifier'), { recursive: true })
  writeFileSync(join(tmp, '.config/agent-notifier/env'), `AGENT_NOTIFIER_BACKEND_URL=http://127.0.0.1:${server.address().port}\nAGENT_NOTIFIER_SHARED_SECRET=s\nAGENT_NOTIFIER_MACHINE=m\n`)
  const hook = (input, args = ['agy']) => new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK, ...args], { env: { HOME: tmp, PATH: process.env.PATH }, stdio: ['pipe', 'pipe', 'ignore'] })
    let out = ''
    child.stdout.on('data', (c) => (out += c))
    child.on('close', (code) => resolve({ code, out }))
    child.stdin.end(JSON.stringify(input))
  })
  return { received, hook }
}

test('手番の始まりから終わりまでを、Antigravity の出来事として送る', async (t) => {
  const { received, hook } = await setup(t)
  transcript(user(new Date(Date.now() - 120_000).toISOString()), said('直しました'))
  for (const input of [
    raw('SessionStart'),
    raw('PreInvocation', { invocationNum: 0 }),
    raw('PreToolUse', question),
    raw('PostToolUse', question),
    raw('PreInvocation', { invocationNum: 1 }),
    raw('Stop', { terminationReason: 'NO_TOOL_CALL', fullyIdle: true }),
  ]) {
    // ツールの前のフックでは、ふつうの許可の確認に任せることを明示する
    assert.deepEqual(await hook(input), { code: 0, out: input.hookEventName === 'PreToolUse' ? '{"decision":"allow"}' : '{}' })
  }
  assert.deepEqual(received.map((b) => [b.agent, b.session_id, b.event, b.message]), [
    ['agy', 'c1', 'start', null],
    ['agy', 'c1', 'prompt', null],
    ['agy', 'c1', 'wait', 'A と B のどちらにしますか'],
    ['agy', 'c1', 'resume', null],
    ['agy', 'c1', 'stop', '直しました'],
  ])
  assert.equal(received.at(-1).cwd, '/work/app')
  assert.ok(received.at(-1).turn_seconds >= 120)
  assert.ok(existsSync(join(machineCache({ home: tmp, machine: 'm' }), 'sessions/agy/c1.json')))
})

for (const [when, agent, input] of [
  ['Antigravity のセッション開始時', 'agy', () => raw('SessionStart')],
  ['Claude Code のセッション終了時', 'claude', () => ({ hook_event_name: 'SessionEnd', session_id: 's1', cwd: '/x' })],
]) {
  test(`${when}に Antigravity の手番記録のうち 7 日を過ぎたものだけを消す`, async (t) => {
    const { hook } = await setup(t)
    const root = join(machineCache({ home: tmp, machine: 'm' }), 'turns/agy')
    for (const days of [6, 8]) {
      const dir = join(root, `day${days}`)
      const at = Date.now() - days * 24 * 3600_000
      recordTurn(dir, 'stop', at)
      utimesSync(dir, new Date(at), new Date(at))
    }
    await hook(input(), [agent])
    assert.deepEqual(readdirSync(root).sort(), agent === 'agy' ? ['c1', 'day6'] : ['day6'])
  })
}

test('送らない入力でも、設定の無いマシンでも、読めない入力でも、返事を返す', async (t) => {
  const { received, hook } = await setup(t)
  assert.deepEqual(await hook(null), { code: 0, out: '{}' })
  assert.deepEqual(await hook(raw('PostInvocation', { invocationNum: 0 })), { code: 0, out: '{}' })
  writeFileSync(join(tmp, '.config/agent-notifier/env'), '')
  assert.deepEqual(await hook(raw('SessionStart')), { code: 0, out: '{}' })
  assert.equal(received.length, 0)
})

test('人が向き合っていないセッションと、設定の無いマシンには、確認待ちの目印を残さない', async (t) => {
  const { received, hook } = await setup(t)
  writeFileSync(join(tmp, '.config/agent-notifier/env'), '')
  await hook(raw('PreToolUse', question))
  assert.equal(received.length, 0)
  assert.ok(!existsSync(waitingDir({ home: tmp, machine: 'm' }, 'agy', 'c1')))
})

test('ほかのエージェントのフックは、標準出力に何も出さない', async (t) => {
  const { hook } = await setup(t)
  const out = await hook({ hook_event_name: 'SessionStart', session_id: 's1', cwd: '/x', source: 'startup' }, [])
  assert.deepEqual(out, { code: 0, out: '' })
})
