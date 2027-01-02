import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { autoReviewed, codex, eventFor, isDaemon, isHeadless, isReview, reviewMessage, turnSeconds, waitMessage, waitingFor } from '../agents/codex.mjs'
import { aliveSessionIds } from '../agents/index.mjs'
import { addWaiting, aliveTrackedSessionIds, announceWaiting, answered, clearWaitingExcept, findAncestor, machineCache, readWaiting, remember, takeWaiting, waitingDir } from '../lib.mjs'
import { recordTurn } from '../turns.mjs'

const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', 'agent-notifier-hook.mjs')
const NOW = 1_800_000_000_000

let tmp
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'agent-notifier-codex-'))
})
// 実行のたびに一時ディレクトリを残すと、node のコピーなどでディスクが埋まる
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

const meta = (source = 'cli', originator = 'codex-tui') => ({ type: 'session_meta', payload: { id: 's1', source, originator } })
const started = (turn_id, secondsAgo) => ({
  type: 'event_msg', payload: { type: 'task_started', turn_id, started_at: NOW / 1000 - secondsAgo },
})
function transcript(...entries) {
  const path = join(tmp, 'rollout.jsonl')
  writeFileSync(path, entries.map((e) => JSON.stringify(e)).join('\n') + '\n')
  return path
}
const of = (hook_event_name, waiting = null, extra = {}) => eventFor({ hook_event_name, ...extra }, waiting)

test('フックの種類ごとに、送る出来事が決まる', () => {
  assert.equal(of('SessionStart', null, { source: 'startup' }), 'start')
  assert.equal(of('SessionStart', null, { source: 'compact' }), null)
  assert.equal(of('UserPromptSubmit'), 'prompt')
  assert.equal(of('PermissionRequest'), 'wait')
  assert.equal(of('Stop'), 'stop')
  assert.equal(of('Interrupt'), 'stop')
  assert.equal(of('SessionEnd'), 'end')
  assert.equal(of('SubagentStop'), null)
})

test('承認したツールが動いたら、再開とする', () => {
  const bash = [{ actor: '', tool: 'Bash' }]
  assert.equal(of('PostToolUse', bash, { tool_name: 'Bash' }), 'resume')
  assert.equal(of('PostToolUse', bash, { tool_name: 'apply_patch' }), null)
  assert.equal(of('PostToolUse', null, { tool_name: 'Bash' }), null)
})

test('サブエージェントは親と同じセッションの ID で届くので、誰のツールかを見分ける', () => {
  const permission = { hook_event_name: 'PermissionRequest', tool_name: 'Bash' }
  assert.deepEqual(waitingFor(permission), { actor: '', tool: 'Bash' })
  assert.deepEqual(waitingFor({ ...permission, agent_id: 'sub1' }), { actor: 'sub1', tool: 'Bash' })
  // 親が許可を待っているあいだに、サブエージェントの同じ名前のツールが終わった
  assert.equal(of('PostToolUse', [waitingFor(permission)], { tool_name: 'Bash', agent_id: 'sub1' }), null)
  assert.equal(of('PostToolUse', [waitingFor(permission)], { tool_name: 'Bash' }), 'resume')
})

// 入力の形は、Codex 0.180.0 のフックの入力から取った。PermissionRequest には tool_use_id が無い
test('コマンドの許可は、同じコマンドが動いたときだけ再開とする', () => {
  const waiting = [waitingFor({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'touch a', description: '理由', sandbox_permissions: 'require_escalated' } })]
  const post = (command) => of('PostToolUse', waiting, { tool_name: 'Bash', tool_use_id: 'exec-1', tool_input: { command } })
  assert.equal(post('echo ok'), null)
  assert.equal(post('touch a'), 'resume')
  assert.ok(!JSON.stringify(waiting).includes('touch a'))
})

test('許可のときと動いたあとで入力が同じとは限らないツールは、名前だけで見る', () => {
  // apply_patch は、許可を求めるときだけ、末尾の改行が落ちる
  const patch = waitingFor({ tool_name: 'apply_patch', tool_input: { command: '*** End Patch' } })
  assert.equal(of('PostToolUse', [patch], { tool_name: 'apply_patch', tool_input: { command: '*** End Patch\n' } }), 'resume')
  // 通信の許可のコマンドは、動いているコマンドが分からないと、送り先になる
  const network = waitingFor({ tool_name: 'Bash', tool_input: { command: 'network-access https://example.test:443', description: 'network-access https://example.test:443' } })
  assert.equal(of('PostToolUse', [network], { tool_name: 'Bash', tool_input: { command: 'curl https://example.test' } }), 'resume')
})

test('名前だけで見る待ちより、入力が一致する待ちを先に外す', () => {
  const network = waitingFor({ tool_name: 'Bash', tool_input: { command: 'curl x', description: 'network-access x' } })
  const touch = waitingFor({ tool_name: 'Bash', tool_input: { command: 'touch a' } })
  const post = (command) => answered([network, touch], { tool_name: 'Bash', tool_input: { command } })
  assert.deepEqual(post('touch a'), [touch])
  assert.deepEqual(post('curl x'), [network])
})

test('質問は、tool_use_id が同じツールが終わったときだけ再開とする', () => {
  const ask = { tool_name: 'request_user_input', tool_use_id: 'call_1', tool_input: { questions: [] } }
  assert.equal(of('PostToolUse', [waitingFor(ask)], { ...ask, tool_use_id: 'call_2' }), null)
  assert.equal(of('PostToolUse', [waitingFor(ask)], ask), 'resume')
})

// 会話記録の形は、Codex 0.180.0 の記録から取った。`task_started` のあとに、手番の設定と、セッションの設定が並ぶ
const turnContext = (turn_id, approvals_reviewer, approval_policy = 'on-request') => ({
  type: 'turn_context', payload: { turn_id, approval_policy, approvals_reviewer },
})
const settings = (approvals_reviewer, approval_policy = 'on-request') => ({
  type: 'event_msg', payload: { type: 'thread_settings_applied', thread_settings: { approval_policy, approvals_reviewer } },
})

/** 会話記録がこの内容のときに、許可を求める入力に自動レビュアーが答えるか */
const reviewed = (entries, extra = {}) =>
  autoReviewed({ hook_event_name: 'PermissionRequest', turn_id: 't1', tool_name: 'Bash', ...extra }, entries.map((e) => `${JSON.stringify(e)}\n`).join(''))
const auto = [meta(), turnContext('t1', 'auto_review'), settings('auto_review')]

test('自動レビュアーが答える許可は、確認待ちとして送らない', () => {
  assert.equal(of('PermissionRequest', null, { auto_reviewed: true }), null)
  assert.equal(of('PermissionRequest', null, { auto_reviewed: false }), 'wait')
  // 本人への質問は、レビュアーに回らない
  assert.equal(of('PreToolUse', null, { tool_name: 'request_user_input', auto_reviewed: true }), 'wait')
})

test('許可に自動レビュアーが答えるかを、会話記録にある設定で見分ける', () => {
  assert.equal(reviewed(auto), true)
  assert.equal(reviewed([turnContext('t1', 'auto_review', { granular: { rules: true } }), settings('auto_review')]), true)
  assert.equal(reviewed([turnContext('t1', 'user'), settings('user')]), false)
  // 会話の本文に設定の名前が出てきても、設定と取り違えない
  const message = { type: 'response_item', payload: { type: 'message', content: [{ text: '"turn_context" "thread_settings_applied" "approvals_reviewer":"user"' }] } }
  assert.equal(reviewed([...auto, message]), true)
})

test('手番の途中でレビュアーを切り替えたときは、自動レビュアーが答えるとみなさない', () => {
  // 自動レビュアーに切り替えても、その手番の許可は本人に回る（0.180.0 で確認）
  assert.equal(reviewed([turnContext('t1', 'user'), settings('user'), settings('auto_review')]), false)
  assert.equal(reviewed([...auto, settings('user')]), false)
})

test('自動レビュアーが答えると言い切れない許可は、自動レビュアーが答えるとみなさない', () => {
  // 会話記録を読めない、この手番の設定が無い、手番が分からない
  assert.equal(autoReviewed({ turn_id: 't1', tool_name: 'Bash' }, null), false)
  assert.equal(reviewed([turnContext('t0', 'auto_review'), settings('auto_review')]), false)
  assert.equal(reviewed([turnContext('t1', 'auto_review')]), false)
  assert.equal(reviewed(auto, { turn_id: undefined }), false)
  // 最後の設定にレビュアーが書かれていない（古い設定で判定しない）
  const applied = (payload) => ({ type: 'event_msg', payload: { type: 'thread_settings_applied', ...payload } })
  assert.equal(reviewed([...auto, applied({ thread_settings: { approval_policy: 'untrusted' } })]), false)
  assert.equal(reviewed([...auto, applied({})]), false)
  // 最後の設定が、書きかけか壊れている
  const lines = auto.map((e) => `${JSON.stringify(e)}\n`).join('')
  assert.equal(autoReviewed({ turn_id: 't1', tool_name: 'Bash' }, `${lines}{"type":"event_msg","payload":{"type":"thread_sett`), false)
  assert.equal(autoReviewed({ turn_id: 't1', tool_name: 'Bash' }, `${lines}{"type":"event_msg","payload":{"type":"thread_settings_applied","thr\n`), false)
  // レビュアーに回らない許可の方針
  assert.equal(reviewed([turnContext('t1', 'auto_review', 'untrusted'), settings('auto_review', 'untrusted')]), false)
  // ChatGPT のアプリのツールは、アプリごとの設定で本人に回ることがある
  assert.equal(reviewed(auto, { tool_name: 'mcp__codex_apps__calendar__create_event' }), false)
  assert.equal(reviewed(auto, { tool_name: 'mcp__x__y' }), true)
})

test('本人への質問は、質問のツールが動く前に確認待ちとし、答えたら再開とする', () => {
  const ask = { tool_name: 'request_user_input', tool_input: { questions: [{ question: 'どちらにしますか' }] } }
  assert.equal(of('PreToolUse', null, ask), 'wait')
  assert.equal(of('PreToolUse', null, { tool_name: 'Bash' }), null)
  assert.equal(waitMessage(ask), 'どちらにしますか')
  assert.equal(of('PostToolUse', [waitingFor(ask)], ask), 'resume')
})

test('すぐ打ち切られるフックを見分ける', () => {
  assert.equal(codex.hurried({ hook_event_name: 'Interrupt' }), true)
  assert.equal(codex.hurried({ hook_event_name: 'SessionEnd' }), true)
  assert.equal(codex.hurried({ hook_event_name: 'Stop' }), false)
})

test('確認待ちの本文は、求めている理由。無ければツールの名前で、コマンドは載せない', () => {
  assert.equal(waitMessage({ tool_name: 'Bash', tool_input: { command: 'touch a', description: '作ってよいですか' } }), '作ってよいですか')
  // コマンドには、トークンなどが入っていることがある
  assert.equal(waitMessage({ tool_name: 'Bash', tool_input: { command: 'curl -H "Authorization: Bearer secret" https://example.test' } }), 'Bash')
  assert.equal(waitMessage({ tool_name: 'mcp__x__y', tool_input: {} }), 'mcp__x__y')
  assert.equal(waitMessage({}), null)
})

test('MCP ツールの許可では、引数を載せず、ツールの名前だけを本文にする', () => {
  for (const tool_name of ['mcp__x__y', 'mcp__codex_apps__calendar__create_event']) {
    assert.equal(waitMessage({ tool_name, tool_input: { description: '引数の文', questions: [{ question: '引数の問い' }] } }), tool_name)
  }
})

test('通信の許可では、送り先をホスト名までにする', () => {
  const message = (target) => waitMessage({ tool_name: 'Bash', tool_input: { command: 'curl x', description: `network-access ${target}` } })
  for (const target of ['https://user:hidden@example.test:443/hidden?token=hidden#hidden', 'example.test:443', 'example.test', 'socks5://example.test:1080']) {
    assert.equal(message(target), 'Bash (example.test)')
  }
  assert.equal(message('https://[::1]:443/hidden'), 'Bash ([::1])')
  // ホスト名を読み取れなければ、ツールの名前だけにする
  for (const target of ['', 'https://', 'hidden hidden']) assert.equal(message(target), 'Bash')
})

test('手番の長さは、同じ手番の始まりから数える', () => {
  const transcript_path = transcript(meta(), started('t1', 900), started('t2', 300))
  assert.equal(turnSeconds({ transcript_path, turn_id: 't1' }, NOW), 900)
  assert.equal(turnSeconds({ transcript_path, turn_id: 't2' }, NOW), 300)
  assert.equal(turnSeconds({ transcript_path, turn_id: 'none' }, NOW), null)
  assert.equal(turnSeconds({ transcript_path: null }, NOW), null)
})

test('本人が止めた手番は、長くても通知しない', () => {
  const transcript_path = transcript(meta(), started('t1', 900))
  assert.equal(turnSeconds({ hook_event_name: 'Interrupt', transcript_path, turn_id: 't1' }, NOW), 0)
})

test('codex exec を、人が向き合っていないセッションとして見分ける', () => {
  assert.equal(isHeadless(transcript(meta('exec', 'codex_exec'))), true)
  assert.equal(isHeadless(transcript(meta('cli'))), false)
  assert.equal(isHeadless(transcript(meta('vscode'))), false)
  // codex exec のサブエージェントの記録は、source がサブエージェントの情報になる
  assert.equal(isHeadless(transcript(meta({ subagent: { thread_spawn: {} } }, 'codex_exec'))), true)
  assert.equal(isHeadless(transcript(meta({ subagent: { thread_spawn: {} } }))), false)
  assert.equal(isHeadless(null), false)
})

test('/review の手番を、会話記録の 1 行目で見分ける', () => {
  assert.equal(isReview(transcript(meta({ subagent: 'review' }))), true)
  assert.equal(isReview(transcript(meta('cli'))), false)
  assert.equal(isReview(transcript(meta({ subagent: { thread_spawn: {} } }))), false)
  assert.equal(isReview(null), false)
})

test('/review の結果は、全体の評価と指摘の題だけを本文にする', () => {
  const output = { findings: [{ title: '[P1] 足し算に戻す', body: '長い説明' }, { title: '[P2] 名前を直す' }], overall_explanation: '足し算が壊れています。' }
  assert.equal(reviewMessage(JSON.stringify(output)), '足し算が壊れています。\n- [P1] 足し算に戻す\n- [P2] 名前を直す')
  assert.equal(reviewMessage(JSON.stringify({ findings: [], overall_explanation: '問題ありません。' })), '問題ありません。')
  // 決まった形でない返事は、そのまま出す
  assert.equal(reviewMessage('問題ありません。'), '問題ありません。')
  assert.equal(reviewMessage('{"other":1}'), '{"other":1}')
  assert.equal(reviewMessage('null'), 'null')
  assert.equal(reviewMessage(null), null)
})

test('フックを起動したエージェントのプロセスを、親をたどって探す', () => {
  const tree = {
    30: { ppid: 20, procStart: 'x', command: 'sh' },
    20: { ppid: 10, procStart: 'Fri Dec 25 00:15:20 2026', command: 'codex' },
    10: { ppid: 1, procStart: 'y', command: 'claude' },
  }
  const ask = (pid) => tree[pid] ?? null
  assert.deepEqual(findAncestor(['codex'], { pid: 30, ask }), { command: 'codex', pid: 20, procStart: 'Fri Dec 25 00:15:20 2026' })
  assert.equal(findAncestor(['claude', 'codex'], { pid: 30, ask }).command, 'codex')
  assert.equal(findAncestor(['claude'], { pid: 30, ask }).pid, 10)
  assert.equal(findAncestor(['claude'], { pid: 30, ask, depth: 2 }), null)
  assert.equal(findAncestor(['codex'], { pid: 99, ask }), null)
  assert.equal(findAncestor(['codex'], { pid: 30, ask: () => { throw new Error('no ps') } }), null)
})

test('生きているセッションだけを返し、落ちたセッションのファイルは捨てる', () => {
  const dir = join(tmp, 'sessions')
  assert.deepEqual(aliveTrackedSessionIds(dir), [])
  remember(dir, 'live', { pid: 1, procStart: 'Fri Dec 25 00:15:20 2026' })
  remember(dir, 'dead', { pid: 2, procStart: 'Fri Dec 25 00:15:20 2026' })
  assert.deepEqual(aliveTrackedSessionIds(dir, () => new Map([[1, null]])), ['live'])
  assert.deepEqual(readdirSync(dir), ['live.json'])
})

test('プロセスの分からないセッションは、終わりの出来事が届くまで生きているものとして扱う', () => {
  // 動いているのにプロセスを見つけられなかったセッションや、常駐のプロセスに任されたセッションを消さない
  const dir = join(tmp, 'sessions')
  remember(dir, 'live', { pid: 1, procStart: 'Fri Dec 25 00:15:20 2026' })
  remember(dir, 'dead', { pid: 2, procStart: 'Fri Dec 25 00:15:20 2026' })
  remember(dir, 'unknown', null)
  const starts = () => new Map([[1, null]])
  const day = 24 * 3600_000
  assert.deepEqual(aliveTrackedSessionIds(dir, starts).sort(), ['live', 'unknown'])
  // 確認待ちのまま週末を越えても消さない
  assert.deepEqual(aliveTrackedSessionIds(dir, starts, Date.now() + 3 * day).sort(), ['live', 'unknown'])
  assert.deepEqual(readdirSync(dir).sort(), ['live.json', 'unknown.json'])
  // 終わりの出来事を送れずに落ちたものが、いつまでも残らないようにする
  assert.deepEqual(aliveTrackedSessionIds(dir, starts, Date.now() + 8 * day), ['live'])
  assert.deepEqual(readdirSync(dir), ['live.json'])
})

test('生きているセッションはエージェントごとに分け、一覧が分からないエージェントは入れない', () => {
  const where = { home: tmp, env: {}, machine: 'm' }
  // Claude Code を使っていないマシンでも、Codex の一覧は送る
  assert.deepEqual(aliveSessionIds(where), { codex: [], agy: [] })
  mkdirSync(join(tmp, '.claude/sessions'), { recursive: true })
  assert.deepEqual(aliveSessionIds(where), { claude: [], codex: [], agy: [] })
  remember(join(tmp, '.cache/agent-notifier/sessions/codex'), 'x1', { pid: process.pid, procStart: '' })
  assert.deepEqual(aliveSessionIds(where), { claude: [], codex: ['x1'], agy: [] })
})

test('書き残したセッションのディレクトリが読めないときは、分からないとする', () => {
  const file = join(tmp, 'not-a-directory')
  writeFileSync(file, '')
  assert.equal(aliveTrackedSessionIds(file), null)
})

// ---- 実際にフックを動かす ----

const cache = () => machineCache({ home: tmp, machine: 'm' })
const marker = () => waitingDir({ home: tmp, machine: 'm' }, 'codex', 's1')

async function setup(t) {
  const received = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      received.push(JSON.parse(body))
      res.end('{}')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  mkdirSync(join(tmp, '.config/agent-notifier'), { recursive: true })
  writeFileSync(
    join(tmp, '.config/agent-notifier/env'),
    `AGENT_NOTIFIER_BACKEND_URL=http://127.0.0.1:${server.address().port}\nAGENT_NOTIFIER_SHARED_SECRET=s\nAGENT_NOTIFIER_MACHINE=m\n`,
  )
  mkdirSync(join(tmp, '.claude/sessions'), { recursive: true })
  // codex という名前のプロセスからフックを起動する
  const codex = join(tmp, 'codex')
  copyFileSync(process.execPath, codex)
  chmodSync(codex, 0o755)
  const launcher = join(tmp, 'launcher.mjs')
  writeFileSync(launcher, `import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
for (const input of JSON.parse(readFileSync(0, 'utf8'))) {
  // \`notify\` は、標準入力ではなく、最後の引数で受け取る
  const [args, stdin] = input.type ? [[JSON.stringify(input)], ''] : [[], JSON.stringify(input)]
  const r = spawnSync(${JSON.stringify(process.execPath)}, [${JSON.stringify(HOOK)}, 'codex', ...args], { input: stdin })
  if (r.status !== 0 || r.stdout.length) process.exit(1)
}
`)
  const run = (inputs, env = {}) => new Promise((resolve) => {
    const child = spawn(codex, [launcher], { env: { HOME: tmp, PATH: '/usr/bin:/bin', ...env } })
    child.on('close', resolve)
    child.stdin.end(JSON.stringify(inputs))
  })
  return { received, run }
}

test('始まりから終わりまでを送り、動いているあいだだけ一覧に載せる', async (t) => {
  const { received, run } = await setup(t)
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't1' }
  const code = await run([
    { ...base, hook_event_name: 'SessionStart', source: 'startup' },
    { ...base, hook_event_name: 'UserPromptSubmit' },
    { ...base, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'touch a' } },
    { ...base, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'touch a' } },
    { ...base, hook_event_name: 'Stop', last_assistant_message: '終わりました' },
    { ...base, hook_event_name: 'SessionEnd' },
  ], { CLAUDE_CODE_BRIDGE_SESSION_ID: 'session_01X' })
  assert.equal(code, 0)
  assert.deepEqual(received.map((b) => b.event), ['start', 'prompt', 'wait', 'resume', 'stop', 'end'])
  assert.deepEqual(received.map((b) => b.alive.codex), [['s1'], ['s1'], ['s1'], ['s1'], ['s1'], []])
  assert.equal(received[2].message, 'Bash')
  assert.ok(received.every((b, i) => i === 0 || b.at >= received[i - 1].at))
  assert.equal(received[4].message, '終わりました')
  // このマシンを ChatGPT アプリにつないでいないので、開く先は無い。起動した側の Claude Code のセッションを開かせない
  assert.ok(received.every((b) => b.url === null))
  assert.ok(received.every((b) => b.agent === 'codex'))
  assert.ok(!existsSync(join(cache(), 'sessions/codex/s1.json')))
})

test('本体とサブエージェントが同時に待っているときは、最後の 1 つに答えが出るまで再開としない', async (t) => {
  const { received, run } = await setup(t)
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't1' }
  const bash = { ...base, tool_name: 'Bash', tool_input: {} }
  await run([
    { ...bash, hook_event_name: 'PermissionRequest', agent_id: 'a', tool_input: { description: 'a の理由' } },
    { ...bash, hook_event_name: 'PermissionRequest', agent_id: 'b', tool_input: { description: 'b の理由' } },
    { ...bash, hook_event_name: 'PostToolUse', agent_id: 'b' },
  ])
  // b に答えが出たら、通知に出ている b の本文を、まだ待っている a の本文で出し直す
  assert.deepEqual(received.map((b) => [b.event, b.message]), [['wait', 'a の理由'], ['wait', 'b の理由'], ['wait', 'a の理由']])
  assert.deepEqual(readWaiting(marker()).map(({ actor, tool }) => [actor, tool]), [['a', 'Bash']])
  await run([{ ...bash, hook_event_name: 'PostToolUse', agent_id: 'a' }])
  assert.deepEqual(received.map((b) => b.event), ['wait', 'wait', 'wait', 'resume'])
  assert.ok(!existsSync(marker()))
})

// Codex 0.180.0 の `/review` の入力から取った形。フックの session_id は元のセッション、会話記録と `notify` の thread-id は
// レビュー用の子スレッドのもの。turn_id と turn-id は一致する
function review(turn = 'r1') {
  const transcript_path = join(tmp, 'review.jsonl')
  const started_at = Math.floor(Date.now() / 1000) - 300
  writeFileSync(transcript_path, [meta({ subagent: 'review' }), { type: 'event_msg', payload: { type: 'task_started', turn_id: turn, started_at } }].map((e) => JSON.stringify(e)).join('\n') + '\n')
  return {
    prompt: { hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd: '/x', turn_id: turn, transcript_path },
    done: { type: 'agent-turn-complete', 'thread-id': 'child', 'turn-id': turn, cwd: '/x', 'input-messages': ['q'], 'last-assistant-message': JSON.stringify({ findings: [], overall_explanation: '問題ありません。' }) },
  }
}

test('/review の終わりを、notify で拾って、元のセッションの手番の終わりとして送る', async (t) => {
  const { received, run } = await setup(t)
  const { prompt, done } = review()
  // 同じ手番の終わりが 2 回届いても、1 回だけ送る
  assert.equal(await run([prompt, done, done]), 0)
  assert.deepEqual(received.map((b) => [b.event, b.session_id, b.message]), [['prompt', 's1', null], ['stop', 's1', '問題ありません。']])
  assert.ok(received[1].turn_seconds >= 300 && received[1].turn_seconds < 330)
  assert.equal(received[1].cwd, '/x')
})

test('ふつうの手番と、Codex が自分で使う手番の notify では、何も送らない', async (t) => {
  const { received, run } = await setup(t)
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't1' }
  const notify = (turn) => ({ type: 'agent-turn-complete', 'thread-id': 's1', 'turn-id': turn, cwd: '/x', 'last-assistant-message': 'm' })
  assert.equal(await run([
    { ...base, hook_event_name: 'UserPromptSubmit' },
    notify('title'),
    { ...base, hook_event_name: 'Stop', last_assistant_message: 'm' },
    notify('t1'),
    { type: 'something-new' },
  ]), 0)
  assert.deepEqual(received.map((b) => b.event), ['prompt', 'stop'])
})

test('/review を止めたあとや、次の入力のあと、Stop が届いたあとの notify では、何も送らない', async (t) => {
  const { received, run } = await setup(t)
  const { prompt, done } = review()
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't2' }
  // Interrupt の turn_id は、レビューの入力のものと違う
  await run([prompt, { ...base, hook_event_name: 'Interrupt' }, done])
  await run([prompt, { ...base, hook_event_name: 'UserPromptSubmit' }, done])
  await run([prompt, { ...prompt, hook_event_name: 'Stop', last_assistant_message: 'm' }, done])
  await run([prompt, { ...base, hook_event_name: 'SessionEnd' }, done])
  assert.deepEqual(received.map((b) => b.event), ['prompt', 'stop', 'prompt', 'prompt', 'prompt', 'stop', 'prompt', 'end'])
})

test('/review のあいだに届いた、残っているサブエージェントの確認待ちで、レビューを忘れない', async (t) => {
  const { received, run } = await setup(t)
  const { prompt, done } = review()
  const sub = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't1', agent_id: 'a', tool_name: 'Bash', tool_input: {} }
  await run([prompt, { ...sub, hook_event_name: 'PermissionRequest' }, { ...sub, hook_event_name: 'PostToolUse' }, done])
  assert.deepEqual(received.map((b) => b.event), ['prompt', 'wait', 'resume', 'stop'])
})

test('同じ /review の notify が同時に届いても 1 回だけ通し、次の /review を消さない', () => {
  const where = { home: tmp, env: {}, machine: 'm' }
  const [first, second] = [review('r1'), review('r2')]
  codex.open(first.prompt, 'prompt', where)
  const input = codex.notified(first.done, where)
  assert.equal(input.session_id, 's1')
  assert.equal(codex.notified(first.done, where), null)
  // 終わりを送る前に、次の `/review` の入力のフックが動いた
  codex.open(second.prompt, 'prompt', where)
  codex.open(input, 'stop', where)
  assert.equal(codex.notified(second.done, where)?.turn_id, 'r2')
})

test('ほかのセッションの入力や終わりで、/review を忘れない', () => {
  const where = { home: tmp, env: {}, machine: 'm' }
  const { prompt, done } = review()
  codex.open(prompt, 'prompt', where)
  codex.open({ session_id: 's2', transcript_path: transcript(meta()) }, 'stop', where)
  assert.equal(codex.notified({ ...done, 'turn-id': '../r1' }, where), null)
  assert.equal(codex.notified(done, where)?.session_id, 's1')
})

test('codex exec の中の /review は送らない', async (t) => {
  const { received, run } = await setup(t)
  const { prompt, done } = review()
  writeFileSync(prompt.transcript_path, JSON.stringify(meta({ subagent: 'review' }, 'codex_exec')) + '\n')
  await run([prompt, done])
  assert.equal(received.length, 0)
})

test('会話記録を残さない、Codex が自分で使うセッションは送らない', async (t) => {
  const { received, run } = await setup(t)
  await run([
    { session_id: 's1', cwd: '/', transcript_path: null, hook_event_name: 'SessionStart', source: 'startup' },
    { session_id: 's1', cwd: '/', transcript_path: null, hook_event_name: 'Stop', last_assistant_message: '{"suggestions":[]}' },
  ])
  assert.equal(received.length, 0)
  assert.ok(!existsSync(join(cache(), 'sessions/codex/s1.json')))
})

// `sqlite3` コマンドが無い環境では、つないだ記録を作れない（フックは URL を付けずに動く）
const NO_SQLITE = { skip: spawnSync('/usr/bin/sqlite3', ['-version']).status !== 0 && '/usr/bin/sqlite3 が無い' }
const ENROLLMENTS = 'CREATE TABLE remote_control_enrollments (environment_id TEXT, updated_at INTEGER, remote_control_enabled INTEGER)'

/** ChatGPT アプリにつないだ記録（ID、更新の時刻、有効か）を持つ、Codex のホームディレクトリを作る */
function enrolledHome(t, rows, file = 'state_5.sqlite') {
  const home = mkdtempSync(join(tmpdir(), 'agent-notifier-codex-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const values = rows.map(([id, at, enabled = null]) => `(${id === null ? 'NULL' : `'${id}'`}, ${at}, ${enabled === null ? 'NULL' : enabled})`).join(', ')
  const sql = `${ENROLLMENTS};${values ? ` INSERT INTO remote_control_enrollments VALUES ${values};` : ''}`
  execFileSync('sqlite3', [join(home, file), sql])
  return home
}

test('ChatGPT アプリにつないだマシンでは、そのセッションを開く URL を付ける', NO_SQLITE, (t) => {
  const home = enrolledHome(t, [['env_old', 1], ['env_new', 2], [null, 3]])
  assert.equal(codex.url({ CODEX_HOME: home }, { session_id: 's1' }), 'https://chatgpt.com/codex/remote/thread/s1?hostId=env_new')
  assert.equal(codex.url({ CODEX_HOME: home, CODEX_SESSION_ID: 'x1' }, null), 'https://chatgpt.com/codex/remote/thread/x1?hostId=env_new')
  // 本人の sqlite3 の設定で、出力の形を変えさせない
  const config = mkdtempSync(join(tmpdir(), 'agent-notifier-sqlite-config-'))
  mkdirSync(join(config, 'sqlite3'))
  writeFileSync(join(config, 'sqlite3/sqliterc'), '.headers on\n.mode json\n')
  const before = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = config
  t.after(() => {
    if (before === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = before
    rmSync(config, { recursive: true, force: true })
  })
  assert.equal(codex.url({ CODEX_HOME: home }, { session_id: 's1' }), 'https://chatgpt.com/codex/remote/thread/s1?hostId=env_new')
  // 番号の大きいデータベースを読む
  execFileSync('sqlite3', [join(home, 'state_12.sqlite'), `${ENROLLMENTS}; INSERT INTO remote_control_enrollments VALUES ('env_12', 1, 1);`])
  assert.equal(codex.url({ CODEX_HOME: home }, { session_id: 's1' }), 'https://chatgpt.com/codex/remote/thread/s1?hostId=env_12')
})

test('ChatGPT アプリにつないだマシンのフックは、通知に URL を付けて送る', NO_SQLITE, async (t) => {
  const { received, run } = await setup(t)
  const home = enrolledHome(t, [['env_1', 1]])
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't1' }
  await run([
    { ...base, hook_event_name: 'SessionStart', source: 'startup' },
    { ...base, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'touch a' } },
  ], { CODEX_HOME: home })
  assert.deepEqual(received.map((b) => [b.event, b.url]), [
    ['start', 'https://chatgpt.com/codex/remote/thread/s1?hostId=env_1'],
    ['wait', 'https://chatgpt.com/codex/remote/thread/s1?hostId=env_1'],
  ])
})

test('セッションの ID が分からないときと、ChatGPT アプリにつないでいないときは、開く先を付けない', NO_SQLITE, (t) => {
  const home = enrolledHome(t, [['env_1', 1]])
  assert.equal(codex.url({ CODEX_HOME: home }, null), null)
  assert.equal(codex.url({ CODEX_HOME: home }, { session_id: 'x'.repeat(201) }), null)
  assert.ok(codex.url({ CODEX_HOME: home }, { session_id: 'x'.repeat(200) }))
  assert.equal(codex.url({ CODEX_HOME: home, CODEX_SESSION_ID: 'a b' }, null), null)
  assert.equal(codex.url({}, { session_id: 's1' }), null)
  assert.equal(codex.url({ HOME: join(home, 'none') }, { session_id: 's1' }), null)
  assert.equal(codex.url({ CODEX_HOME: enrolledHome(t, []) }, { session_id: 's1' }), null)
  // 接続を無効にした記録は使わない
  assert.equal(codex.url({ CODEX_HOME: enrolledHome(t, [['env_off', 2, 0]]) }, { session_id: 's1' }), null)
  assert.equal(codex.url({ CODEX_HOME: enrolledHome(t, [['env_on', 1, 1], ['env_off', 2, 0]]) }, { session_id: 's1' }), 'https://chatgpt.com/codex/remote/thread/s1?hostId=env_on')
  // URL に入れられない値は使わない
  assert.equal(codex.url({ CODEX_HOME: enrolledHome(t, [['a&b=c', 1]]) }, { session_id: 's1' }), null)
  // 表が無い（Codex が保存のしかたを変えた）
  const broken = mkdtempSync(join(tmpdir(), 'agent-notifier-codex-home-'))
  t.after(() => rmSync(broken, { recursive: true, force: true }))
  execFileSync('sqlite3', [join(broken, 'state_5.sqlite'), 'CREATE TABLE other (x)'])
  assert.equal(codex.url({ CODEX_HOME: broken }, { session_id: 's1' }), null)
})

test('同時に届いた確認待ちを、互いに上書きしない', async (t) => {
  const { received } = await setup(t)
  const wait = (id) => ({ hook_event_name: 'PermissionRequest', session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), tool_name: 'Bash', tool_input: {}, agent_id: id })
  const hook = (input) => new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK, 'codex'], { env: { HOME: tmp, PATH: process.env.PATH }, stdio: ['pipe', 'ignore', 'ignore'] })
    child.on('close', resolve)
    child.stdin.end(JSON.stringify(input))
  })
  await Promise.all(['a', 'b', 'c', 'd'].map((id) => hook(wait(id))))
  assert.equal(received.length, 4)
  assert.deepEqual(readWaiting(marker()).map((w) => w.actor).sort(), ['a', 'b', 'c', 'd'])
})

/** 権限の下 3 桁 */
const modeOf = (path) => (statSync(path).mode & 0o777).toString(8)

test('手元に残すファイルとディレクトリは、本人だけが読めるように作る', () => {
  const root = join(tmp, 'cache')
  const wait = addWaiting(join(root, 'waiting/s1'), { actor: '', tool: 'Bash' })
  remember(join(root, 'sessions/codex'), 's1', null)
  recordTurn(join(root, 'turns/s1'), 'stop', 1)
  const [turn] = readdirSync(join(root, 'turns/s1'))
  for (const file of [wait, join(root, 'sessions/codex/s1.json'), join(root, 'turns/s1', turn)]) assert.equal(modeOf(file), '600', file)
  for (const dir of ['waiting', 'waiting/s1', 'sessions', 'sessions/codex', 'turns', 'turns/s1']) assert.equal(modeOf(join(root, dir)), '700', dir)
})

test('前のバージョンが作った目印の権限を、次に触れたときに直す', () => {
  const dir = join(tmp, 'waiting/s1')
  const loosen = (path) => {
    chmodSync(path, 0o644)
    for (const d of [dir, dirname(dir)]) chmodSync(d, 0o755)
  }
  const quiet = addWaiting(dir, { actor: '', tool: 'Bash', quiet: true })
  loosen(quiet)
  const announced = announceWaiting(dir, readWaiting(dir)[0])
  assert.deepEqual([announced, dir, dirname(dir)].map(modeOf), ['600', '700', '700'])
  loosen(announced)
  addWaiting(dir, { actor: '', tool: 'Bash', quiet: true })
  assert.deepEqual([announced, dir, dirname(dir)].map(modeOf), ['600', '700', '700'])
})

test('同じツールの確認待ち 2 件に、同時に答えが出ても、どちらも外す', () => {
  const dir = join(tmp, 'waiting/s1')
  for (const name of ['1-1.json', '2-2.json']) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, name), JSON.stringify({ actor: '', tool: 'Bash' }))
  }
  // 2 つのフックが、同じ一覧を読んでから外しにいく
  const seen = readWaiting(dir)
  const input = { tool_name: 'Bash' }
  assert.deepEqual([takeWaiting(dir, seen, input), takeWaiting(dir, seen, input)].map((taken) => taken.map((w) => w.file)), [['1-1.json'], ['2-2.json']])
  assert.deepEqual(takeWaiting(dir, seen, input), [])
  assert.equal(readWaiting(dir), null)
})

test('サブエージェントが指示を受けても、ほかのサブエージェントの確認待ちを解除しない', async (t) => {
  // Codex は、サブエージェントへの指示でも UserPromptSubmit を、親の session_id と agent_id を付けて呼ぶ
  const { received, run } = await setup(t)
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't1' }
  await run([
    { ...base, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: {}, agent_id: 'a' },
    { ...base, hook_event_name: 'UserPromptSubmit', agent_id: 'b' },
    { ...base, hook_event_name: 'Stop', agent_id: 'b' },
  ])
  assert.deepEqual(received.map((b) => b.event), ['wait'])
  assert.deepEqual(readWaiting(marker()).map((w) => w.actor), ['a'])
})

test('答えを待たずに終わる質問は、本人の次の入力まで確認待ちのままにする', async (t) => {
  // 0.180.0 の既定のモデルは request_user_input_async を使う。質問を出すとツールも手番も終わる
  const { received, run } = await setup(t)
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't1' }
  const ask = { ...base, tool_name: 'request_user_input_async', tool_input: { questions: [{ title: 'どちらにしますか' }] } }
  await run([
    { ...ask, hook_event_name: 'PreToolUse' },
    { ...ask, hook_event_name: 'PostToolUse', tool_response: { accepted: true } },
    { ...base, hook_event_name: 'Stop', last_assistant_message: '質問しました' },
  ])
  assert.deepEqual(received.map((b) => [b.event, b.message]), [['wait', 'どちらにしますか']])
  assert.equal(readWaiting(marker()).length, 1)
  await run([{ ...base, hook_event_name: 'UserPromptSubmit' }, { ...base, hook_event_name: 'Stop' }])
  assert.deepEqual(received.map((b) => b.event), ['wait', 'prompt', 'stop'])
  assert.equal(readWaiting(marker()), null)
})

test('質問のあとも作業を続けてから終わった手番は、最後の発言で確認待ちを送り直す', async (t) => {
  // モデルは、答えを待たずに、仮定を置いて作業を続けることがある。終わったことが伝わらないと、完了に気づけない
  const { received, run } = await setup(t)
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't1' }
  const dir = marker()
  await run([{ ...base, hook_event_name: 'PreToolUse', tool_name: 'request_user_input_async', tool_input: { questions: [{ title: 'どの DB にしますか' }] } }])
  // 質問を 1 分前に出したことにする（待ちができた時刻は、ファイルの名前にある）
  const [file] = readdirSync(dir)
  renameSync(join(dir, file), join(dir, `${Date.now() - 60_000}-1.json`))
  await run([{ ...base, hook_event_name: 'Stop', last_assistant_message: 'A と仮定して終えました' }])
  assert.deepEqual(received.map((b) => [b.event, b.message]), [['wait', 'どの DB にしますか'], ['wait', 'A と仮定して終えました']])
  assert.equal(readWaiting(dir).length, 1)
})

test('答えを待たずに終わる質問のあとに本人が止めたら、確認待ちを解除する', async (t) => {
  const { received, run } = await setup(t)
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't1' }
  await run([
    { ...base, hook_event_name: 'PreToolUse', tool_name: 'request_user_input_async', tool_input: { questions: [{ title: 'q' }] } },
    { ...base, hook_event_name: 'Interrupt' },
  ])
  assert.deepEqual(received.map((b) => b.event), ['wait', 'stop'])
})

/** サブエージェント a が許可を待っている。会話記録は、サブエージェントのもの */
function subagentWait(...ended) {
  const transcript_path = join(tmp, 'sub.jsonl')
  const event = (type, turn_id) => ({ type: 'event_msg', payload: { type, root_turn_id: 't1', turn_id } })
  // 親から受け継いだ、親の手番の終わりも入っている
  writeFileSync(transcript_path, [meta({ subagent: {} }), event('turn_aborted', 't1'), ...ended.map((type) => event(type, 'sub-turn'))].map((e) => `${JSON.stringify(e)}\n`).join(''))
  const base = { session_id: 's1', cwd: '/x', transcript_path, turn_id: 'sub-turn', agent_id: 'a', tool_name: 'Bash' }
  return {
    ask: { ...base, hook_event_name: 'PermissionRequest', tool_input: { command: 'touch a', description: '理由' } },
    ran: { ...base, hook_event_name: 'PostToolUse', tool_input: { command: 'touch a' } },
  }
}

test('サブエージェントが待っているあいだに本体が止まっても、確認待ちのままにし、答えが出たら待機に戻す', async (t) => {
  const { received, run } = await setup(t)
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't1' }
  const { ask, ran } = subagentWait()
  await run([{ ...base, hook_event_name: 'UserPromptSubmit' }, ask, { ...base, hook_event_name: 'Stop', last_assistant_message: '任せました' }])
  assert.deepEqual(received.map((b) => b.event), ['prompt', 'wait'])
  // 本体の手番は終わっているので、実行中には戻さない。長さを 0 にして、完了は通知しない
  await run([ran])
  assert.deepEqual(received.map((b) => [b.event, b.turn_seconds]), [['prompt', null], ['wait', null], ['stop', 0]])
})

test('本体が止まっても、サブエージェントの確認待ちの本文を、本体の最後の発言に変えない', async (t) => {
  const { received, run } = await setup(t)
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't1' }
  const dir = marker()
  const stop = { ...base, hook_event_name: 'Stop', last_assistant_message: '任せました' }
  await run([subagentWait().ask])
  const [file] = readdirSync(dir)
  renameSync(join(dir, file), join(dir, `${Date.now() - 60_000}-1.json`))
  await run([stop])
  assert.deepEqual(received.map((b) => [b.event, b.message]), [['wait', '理由']])
  // 通知に出ているのが、本体と一緒に終わった待ちなら、残っている待ちの本文で出し直す
  await run([{ ...base, hook_event_name: 'PermissionRequest', tool_name: 'mcp__s__ask', tool_input: {} }, stop])
  assert.deepEqual(received.slice(1).map((b) => [b.event, b.message]), [['wait', 'mcp__s__ask'], ['wait', '理由']])
})

test('本人の次の入力で本体への質問だけが片付いたら、残っているサブエージェントの確認待ちを出し直す', async (t) => {
  const { received, run } = await setup(t)
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't1' }
  await run([
    subagentWait().ask,
    { ...base, hook_event_name: 'PreToolUse', tool_name: 'request_user_input_async', tool_input: { questions: [{ title: 'q' }] } },
    { ...base, hook_event_name: 'UserPromptSubmit' },
  ])
  assert.deepEqual(received.map((b) => [b.event, b.message]), [['wait', '理由'], ['wait', 'q'], ['wait', '理由']])
})

test('本体が止まったあとに届いたサブエージェントの確認待ちも、答えが出たら待機に戻す', async (t) => {
  const { received, run } = await setup(t)
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't1' }
  const { ask, ran } = subagentWait()
  await run([{ ...base, hook_event_name: 'Stop' }, ask, ran])
  assert.deepEqual(received.map((b) => b.event), ['stop', 'wait', 'stop'])
  // 次の手番が始まったら、ふつうの再開に戻る
  await run([{ ...base, hook_event_name: 'UserPromptSubmit' }, ask, ran])
  assert.deepEqual(received.slice(3).map((b) => b.event), ['prompt', 'wait', 'resume'])
})

test('本体が止まるのと並んで答えが出ても、最後は待機に戻る', async (t) => {
  const { received, run } = await setup(t)
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't1' }
  const { ask, ran } = subagentWait()
  await run([ask])
  // Stop のフックが、待ちの一覧を読んでから、目印を片付けるまでのあいだを長くする
  const bin = join(tmp, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'ps'), '#!/bin/sh\nsleep 1.5\n', { mode: 0o755 })
  const during = async (...inputs) => {
    const stop = run([{ ...base, hook_event_name: 'Stop' }], { PATH: `${bin}:/usr/bin:/bin` })
    await new Promise((resolve) => setTimeout(resolve, 500))
    await run(inputs)
    await stop
  }
  await during(ran)
  assert.deepEqual(received.map((b) => b.event), ['wait', 'resume', 'stop'])
  // バックエンドは、起きた時刻の順に反映する
  assert.ok(received[2].at > received[1].at)
  // 答えのあとに次の許可を求めていたら、その確認待ちを、本体の停止で消さない
  received.length = 0
  await run([{ ...base, hook_event_name: 'UserPromptSubmit' }, ask])
  await during(ran, ask)
  assert.deepEqual(received.map((b) => b.event), ['prompt', 'wait', 'resume', 'wait'])
})

/** 起きた時刻の順で、最後の出来事（バックエンドに残る状態） */
const latest = (received) => received.reduce((a, b) => (b.at >= a.at ? b : a)).event

/** `ps` を遅くした環境。フックが、始まってから目印を変えるまでのあいだを長くする */
function slowed() {
  const bin = join(tmp, 'slow-bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'ps'), '#!/bin/sh\ntouch "$HOME/ps-called"\nsleep 1.5\n', { mode: 0o755 })
  return { PATH: `${bin}:/usr/bin:/bin` }
}
/** `slowed` の環境で動かしたフックが、プロセスを調べ始めるまで待つ */
async function reached() {
  const limit = Date.now() + 10_000
  while (!existsSync(join(tmp, 'ps-called')) && Date.now() < limit) await new Promise((resolve) => setTimeout(resolve, 20))
}

test('並んで届いた答えのうち、先に始まったほうが遅れても、すべて答えたら再開になる', async (t) => {
  const { received, run } = await setup(t)
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't1', tool_name: 'Bash' }
  const ask = (id) => ({ ...base, hook_event_name: 'PermissionRequest', agent_id: id, tool_input: { description: `${id} の理由` } })
  const ran = (id) => ({ ...base, hook_event_name: 'PostToolUse', agent_id: id, tool_input: {} })
  await run([ask('a'), ask('b')])
  const slow = run([ran('a')], slowed())
  await reached()
  await run([ran('b')])
  await slow
  assert.deepEqual(received.map((b) => b.event), ['wait', 'wait', 'wait', 'resume'])
  assert.equal(latest(received), 'resume')
})

test('送る前に答えが出た確認待ちは、送らない', async (t) => {
  const { received, run } = await setup(t)
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't1', tool_name: 'Bash', tool_input: { command: 'touch a' } }
  const slow = run([{ ...base, hook_event_name: 'PermissionRequest' }], slowed())
  await reached()
  await run([{ ...base, hook_event_name: 'PostToolUse' }])
  await slow
  assert.deepEqual(received.map((b) => b.event), ['resume'])
})

test('前の手番の終わりが遅れて、次の入力が確認待ちを先に片付けても、実行中のままにする', async (t) => {
  const { received, run } = await setup(t)
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't1', tool_name: 'Bash', tool_input: {} }
  await run([{ ...base, hook_event_name: 'PermissionRequest' }])
  const slow = run([{ ...base, hook_event_name: 'Stop' }], slowed())
  await reached()
  await run([{ ...base, hook_event_name: 'UserPromptSubmit' }])
  await slow
  assert.equal(received.length, 3)
  assert.equal(latest(received), 'prompt')
})

test('求めているあいだに本人が止めた許可は、確認待ちとして送らない', async (t) => {
  const { received, run } = await setup(t)
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't1', tool_name: 'Bash', tool_input: {} }
  const turns = join(cache(), 'turns/codex/s1')
  // 目印を書くのが遅れて、止めた手番のフックが片付けられなかった
  const slow = run([{ ...base, hook_event_name: 'PermissionRequest' }], slowed())
  await reached()
  recordTurn(turns, 'stop', Date.now())
  await slow
  assert.deepEqual(received, [])
  assert.equal(readWaiting(marker()), null)
})

test('遅れた /review の終わりで、次の手番の確認待ちを片付けない', async (t) => {
  const { received, run } = await setup(t)
  const { prompt, done } = review()
  await run([prompt])
  const [name] = readdirSync(join(cache(), 'codex-reviews'))
  const path = join(cache(), 'codex-reviews', name)
  const saved = readFileSync(path)
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't2', tool_name: 'Bash', tool_input: {} }
  await run([{ ...base, hook_event_name: 'UserPromptSubmit' }, { ...base, hook_event_name: 'PermissionRequest' }])
  // notify が、次の入力の前にレビューのファイルを取っていた
  writeFileSync(path, saved)
  await run([done, { ...base, hook_event_name: 'PostToolUse' }])
  assert.deepEqual(received.map((b) => b.event), ['prompt', 'prompt', 'wait', 'resume'])
})

test('次の手番に続くサブエージェントの確認待ちを、遅れた前の手番の終わりで消さない', async (t) => {
  const { received, run } = await setup(t)
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't1' }
  await run([subagentWait().ask])
  const slow = run([{ ...base, hook_event_name: 'Stop' }], slowed())
  await reached()
  await run([{ ...base, hook_event_name: 'UserPromptSubmit' }])
  await slow
  assert.deepEqual(received.map((b) => b.event), ['wait'])
})

test('/review の終わりが遅れても、次の手番の状態を変えない', async (t) => {
  const { received, run } = await setup(t)
  const { prompt, done } = review()
  const next = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't2' }
  const { ask, ran } = subagentWait()
  // notify が、レビューのファイルを取ってから遅れた
  const during = async (...inputs) => {
    received.length = 0
    rmSync(join(tmp, 'ps-called'), { force: true })
    await run([prompt])
    const slow = run([done], slowed())
    await reached()
    await run(inputs)
    await slow
  }
  await during({ ...next, hook_event_name: 'UserPromptSubmit' })
  assert.equal(latest(received), 'prompt')
  await run([ask, ran])
  assert.equal(latest(received), 'resume')
  // 次の手番がもう止まっていたら、答えのあとは待機に戻す
  await during({ ...next, hook_event_name: 'UserPromptSubmit' }, { ...next, hook_event_name: 'Stop' })
  await run([ask, ran])
  assert.equal(latest(received), 'stop')
})

test('1 つの答えで、同じツールの待ちを 2 件外さない', () => {
  const dir = join(tmp, 'waiting/s1')
  mkdirSync(dir, { recursive: true })
  const entry = { actor: '', tool: 'Bash' }
  for (const [name, value] of [['1-1.json', { actor: null, tool: '', resend: true }], ['2-1.json', entry], ['3-1.json', entry]]) writeFileSync(join(dir, name), JSON.stringify(value))
  const seen = readWaiting(dir)
  rmSync(join(dir, '1-1.json')) // 並んで動くフックが、送れなかった再開の目印を先に取った
  assert.deepEqual(takeWaiting(dir, seen, { tool_name: 'Bash' }).map((w) => w.file), ['2-1.json'])
  assert.deepEqual(readWaiting(dir).map((w) => w.file), ['3-1.json'])
})

test('一覧を読んだあとに答えが出た待ちは、残したものとして扱わない', () => {
  // 本体の Stop と、サブエージェントの答えが並んで動いたときに、どちらも送らずに終わらないように
  const dir = join(tmp, 'waiting/s1')
  addWaiting(dir, { actor: 'a', tool: 'Bash' })
  const seen = readWaiting(dir)
  takeWaiting(dir, seen, { tool_name: 'Bash', agent_id: 'a' })
  assert.deepEqual(clearWaitingExcept(dir, seen, () => true), [])
})

test('許可を断られて終わったサブエージェントの確認待ちは、本体が止まったら片付ける', async (t) => {
  // サブエージェントの手番が打ち切られても、Codex はフックを呼ばない
  const { received, run } = await setup(t)
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't1' }
  for (const ended of ['turn_aborted', 'task_complete']) {
    received.length = 0
    await run([subagentWait(ended).ask, { ...base, hook_event_name: 'Stop' }])
    assert.deepEqual(received.map((b) => b.event), ['wait', 'stop'])
    assert.equal(readWaiting(marker()), null)
  }
})

test('調べているあいだに書き直されたセッションのファイルを消さず、生きているものに含める', () => {
  const dir = join(tmp, 'sessions')
  remember(dir, 's1', { pid: 1, procStart: null })
  remember(dir, 'dead', { pid: 2, procStart: null })
  // プロセスを調べているあいだに、同じセッションが新しいプロセスで再開した
  const starts = () => {
    const path = join(dir, 's1.json')
    const { atime, mtime } = statSync(path)
    remember(dir, 's1', { pid: 30, procStart: null })
    utimesSync(path, atime, mtime) // 更新時刻が同じになっても、書き直したと分かる
    return new Map()
  }
  assert.deepEqual(aliveTrackedSessionIds(dir, starts), ['s1'])
  assert.deepEqual(readdirSync(dir), ['s1.json'])
  assert.equal(JSON.parse(readFileSync(join(dir, 's1.json'), 'utf8')).pid, 30)
})

test('Codex がすぐ打ち切るフックは、調べものが遅くても、期限までに送る', async (t) => {
  const { received, run } = await setup(t)
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't1' }
  await run([{ ...base, hook_event_name: 'UserPromptSubmit' }])
  const env = { ...slowed(), CODEX_HOME: join(tmp, 'codex-home') }
  mkdirSync(env.CODEX_HOME)
  writeFileSync(join(env.CODEX_HOME, 'state_1.sqlite'), '')
  writeFileSync(join(tmp, 'slow-bin/sqlite3'), '#!/bin/sh\nexec sleep 5\n', { mode: 0o755 })
  for (const [hook_event_name, event] of [['Interrupt', 'stop'], ['SessionEnd', 'end']]) {
    const started = Date.now()
    await run([{ ...base, hook_event_name }], env)
    assert.equal(received.at(-1).event, event)
    assert.ok(Date.now() - started < 2500, `${hook_event_name}: ${Date.now() - started}ms`)
  }
  // 引数を聞く ps も呼ばない
  assert.equal(existsSync(join(tmp, 'ps-called')), false)
})

test('常駐の app-server を見分ける', () => {
  assert.equal(isDaemon('/opt/homebrew/bin/codex app-server --listen unix://x'), true)
  assert.equal(isDaemon('codex app-server'), true)
  assert.equal(isDaemon('codex -c model=x'), false)
  assert.equal(isDaemon('codex resume my-app-server-notes'), false)
  assert.equal(isDaemon(''), false)
})

test('先に届いた確認待ちに答えが出ても、通知に出ている後の確認待ちを送り直さない', async (t) => {
  const { received, run } = await setup(t)
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't1', tool_name: 'Bash' }
  await run([{ ...base, hook_event_name: 'PermissionRequest', agent_id: 'a', tool_input: { description: 'a の理由' } }])
  // ファイルの名前（時刻）で、届いた順が決まる
  await new Promise((resolve) => setTimeout(resolve, 5))
  await run([
    { ...base, hook_event_name: 'PermissionRequest', agent_id: 'b', tool_input: { description: 'b の理由' } },
    { ...base, hook_event_name: 'PostToolUse', agent_id: 'a' },
  ])
  assert.deepEqual(received.map((b) => [b.event, b.message]), [['wait', 'a の理由'], ['wait', 'b の理由']])
  assert.deepEqual(readWaiting(marker()).map((w) => w.actor), ['b'])
})

test('codex exec は送らない', async (t) => {
  const { received, run } = await setup(t)
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta('exec', 'codex_exec')) }
  assert.equal(await run([{ ...base, hook_event_name: 'SessionStart' }, { ...base, hook_event_name: 'Stop' }]), 0)
  assert.equal(received.length, 0)
})

test('自動レビュアーに回る許可では、何も送らず、確認待ちの目印も残さない', async (t) => {
  const { received, run } = await setup(t)
  const base = { session_id: 's1', cwd: '/x', turn_id: 't1', tool_name: 'Bash', tool_input: { command: 'touch a' } }
  const transcript_path = transcript(...auto)
  await run([
    { ...base, transcript_path, hook_event_name: 'PermissionRequest' },
    { ...base, transcript_path, hook_event_name: 'PostToolUse' },
  ])
  assert.equal(received.length, 0)
  assert.equal(readWaiting(marker()), null)
})

test('Claude Code の出来事にも、動いている Codex のセッションを付ける', async (t) => {
  const { received, run } = await setup(t)
  await run([{ session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), hook_event_name: 'SessionStart' }])
  const path = join(cache(), 'sessions/codex/s1.json')
  // 起動したものは終わっているので、このテストのプロセスに書き換えて、動いていることにする
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), pid: process.pid, procStart: '' }))
  await new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK], { env: { HOME: tmp, PATH: '/usr/bin:/bin' } })
    child.on('close', resolve)
    child.stdin.end(JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'c1', cwd: '/x' }))
  })
  assert.deepEqual(received.at(-1).alive, { claude: [], codex: ['s1'], agy: [] })
})

test('同じホームでも別のマシンの手番の終わりで、サブエージェントの答えを待機に戻さない', async (t) => {
  const { received, run } = await setup(t)
  const base = { session_id: 's1', cwd: '/x', transcript_path: transcript(meta()), turn_id: 't1' }
  await run([{ ...base, hook_event_name: 'Stop' }])
  const other = join(tmp, 'other')
  writeFileSync(other, readFileSync(join(tmp, '.config/agent-notifier/env'), 'utf8').replace('MACHINE=m', 'MACHINE=n'))
  const { ask, ran } = subagentWait()
  await run([ask, ran], { AGENT_NOTIFIER_ENV: other })
  assert.deepEqual(received.map((b) => [b.machine, b.event]), [['m', 'stop'], ['n', 'wait'], ['n', 'resume']])
})

test('同じホームでも別のマシンのセッションやレビューを一覧や通知に含めない', () => {
  const first = { home: tmp, env: {}, machine: 'm' }
  const other = { ...first, machine: 'n' }
  const { prompt, done } = review()
  codex.open(prompt, 'prompt', first)
  assert.deepEqual(codex.aliveSessionIds(other), [])
  assert.equal(codex.notified(done, other), null)
  assert.equal(codex.notified(done, first)?.session_id, 's1')
})

test('共通表の期限を過ぎたセッションと手番の記録だけを除く', (t) => {
  const cases = JSON.parse(readFileSync(new URL('./retention-cases.json', import.meta.url), 'utf8'))
  const dir = join(tmp, 'sessions')
  const old = join(tmp, 'turns', 'old')
  t.mock.method(Date, 'now', () => NOW)
  for (const { seconds, alive, keepFile } of cases) {
    const stamp = NOW / 1000 - seconds
    remember(dir, 'unknown', null)
    utimesSync(join(dir, 'unknown.json'), stamp, stamp)
    assert.equal(aliveTrackedSessionIds(dir, () => new Map(), NOW).includes('unknown'), alive)
    recordTurn(old, 'prompt', 1)
    utimesSync(old, stamp, stamp)
    recordTurn(join(tmp, 'turns', 'new'), 'start', NOW)
    assert.equal(existsSync(old), keepFile)
  }
})
