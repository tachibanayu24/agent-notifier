import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { claude } from '../agents/claude.mjs'
import { codex } from '../agents/codex.mjs'
import { callingAgent } from '../agents/index.mjs'
import { buildCall } from '../lib.mjs'

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'agent-notify.mjs')

let home
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'agent-notify-')))
})
// 実行のたびに一時ディレクトリを残すと、node のコピーなどでディスクが埋まる
afterEach(() => rmSync(home, { recursive: true, force: true }))

function backend(t, { status = 200, pushed = 1 } = {}) {
  const received = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      received.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(body) })
      res.statusCode = status
      res.end(JSON.stringify({ ok: status === 200, pushed }))
    })
  })
  t.after(() => server.close())
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ received, url: `http://127.0.0.1:${server.address().port}` })))
}

function configure(url) {
  mkdirSync(join(home, '.config/agent-notifier'), { recursive: true })
  writeFileSync(join(home, '.config/agent-notifier/env'), `AGENT_NOTIFIER_BACKEND_URL=${url}\nAGENT_NOTIFIER_SHARED_SECRET=s3cret\nAGENT_NOTIFIER_MACHINE=mini\n`)
}

function run(args, extraEnv = {}, cli = CLI) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin', ...extraEnv } })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

test('呼ぶ内容に、マシン、場所、セッション、開く先を入れる', () => {
  const env = { CLAUDE_CODE_SESSION_ID: 's1', CLAUDE_CODE_BRIDGE_SESSION_ID: 'session_01X' }
  assert.deepEqual(buildCall('理由', { agent: claude, env, config: { AGENT_NOTIFIER_MACHINE: 'mini' }, cwd: '/x/factory', workspace: 'Factory' }), {
    machine: 'mini',
    agent: 'claude',
    cwd: '/x/factory',
    workspace: 'Factory',
    session_id: 's1',
    url: 'https://claude.ai/code/session_01X',
    message: '理由',
  })
})

test('呼び出しの理由は先頭の空白と改行を除いてから切り詰める', () => {
  const message = ' \n'.repeat(500) + '許可が要ります'
  const got = buildCall(message, { agent: null, env: {}, config: { AGENT_NOTIFIER_MACHINE: 'mini' }, cwd: '/x', workspace: null })
  assert.equal(got.message, '許可が要ります')
})

test('セッションの外から呼んだときは、セッションと開く先を付けない', () => {
  const got = buildCall('理由', { agent: null, env: {}, config: { AGENT_NOTIFIER_MACHINE: 'mini' }, cwd: '/x', workspace: null })
  assert.equal(got.agent, null)
  assert.equal(got.session_id, null)
  assert.equal(got.url, null)
})

test('呼んだエージェントを、セッションの ID の環境変数で見分ける', () => {
  const never = () => { throw new Error('プロセスをたどらない') }
  assert.equal(callingAgent({}, never), null)
  assert.equal(callingAgent({ CLAUDE_CODE_SESSION_ID: 'c1' }, never), claude)
  assert.equal(callingAgent({ CODEX_SESSION_ID: 'x1' }, never), codex)
})

test('エージェントが別のエージェントを起動していたら、親のプロセスの近いほうを選ぶ', () => {
  const env = { CLAUDE_CODE_SESSION_ID: 'c1', CLAUDE_CODE_BRIDGE_SESSION_ID: 'session_01X', CODEX_SESSION_ID: 'x1' }
  assert.equal(callingAgent(env, () => ({ command: 'codex' })), codex)
  assert.equal(callingAgent(env, () => ({ command: 'claude' })), claude)
  assert.equal(callingAgent(env, () => null), claude)
  // Claude Code から起動された Codex が呼んだときに、Claude Code のセッションを開かせない
  const got = buildCall('理由', { agent: codex, env, config: { AGENT_NOTIFIER_MACHINE: 'mini' }, cwd: '/x', workspace: null })
  assert.deepEqual([got.agent, got.session_id, got.url], ['codex', 'x1', null])
})

test('理由を付けて呼ぶと、バックエンドへ送り、届いた台数を答える', async (t) => {
  const { received, url } = await backend(t)
  configure(url)
  const got = await run(['help', '本番の', 'DB に書く許可が要ります'], { CLAUDE_CODE_SESSION_ID: 's1' })
  assert.equal(got.code, 0, got.stderr)
  assert.match(got.stdout, /通知を送りました（1 台）/)
  assert.deepEqual(received, [
    {
      path: '/v1/help',
      auth: 'Bearer s3cret',
      body: { machine: 'mini', agent: 'claude', cwd: home, workspace: null, session_id: 's1', url: null, message: '本番の DB に書く許可が要ります' },
    },
  ])
})

test('知らせは、同じ内容を /v1/note へ送る', async (t) => {
  const { received, url } = await backend(t)
  configure(url)
  const got = await run(['note', 'アップロードが終わりました'], { CLAUDE_CODE_SESSION_ID: 's1' })
  assert.equal(got.code, 0, got.stderr)
  assert.match(got.stdout, /通知を送りました（1 台）/)
  assert.deepEqual(received.map((r) => [r.path, r.body.session_id, r.body.message]), [['/v1/note', 's1', 'アップロードが終わりました']])
})

test('PATH に置いたリンクから呼んでも動く', async (t) => {
  const { received, url } = await backend(t)
  configure(url)
  const link = join(home, 'agent-notify')
  symlinkSync(CLI, link)
  const got = await run(['help', '理由'], {}, link)
  assert.equal(got.code, 0, got.stderr)
  assert.equal(received.length, 1)
})

test('理由が無い、知らない命令のときは、送らずに使い方を出して失敗する', async (t) => {
  const { received, url } = await backend(t)
  configure(url)
  for (const args of [[], ['help'], ['help', '  '], ['note'], ['done', '理由']]) {
    const got = await run(args)
    assert.equal(got.code, 1, args.join(' '))
    assert.match(got.stderr, /使い方/)
  }
  assert.equal(received.length, 0)
})

test('届かなかったときは、送っていないと言って失敗する', async (t) => {
  const none = await run(['help', '理由'])
  assert.equal(none.code, 1)
  assert.match(none.stderr, /設定/)

  configure('http://127.0.0.1:1')
  const down = await run(['help', '理由'])
  assert.equal(down.code, 1)
  assert.match(down.stderr, /届きませんでした/)

  const refused = await backend(t, { status: 401 })
  configure(refused.url)
  const got = await run(['help', '理由'])
  assert.equal(got.code, 1)
  assert.match(got.stderr, /401/)
})

test('1 台にも送れなかったときは失敗する', async (t) => {
  const { url } = await backend(t, { pushed: 0 })
  configure(url)
  const got = await run(['help', '理由'])
  assert.equal(got.code, 1)
  assert.match(got.stderr, /1 台にも送れませんでした/)
})

test('共有シークレットを出力しない', async (t) => {
  const { url } = await backend(t, { status: 500 })
  configure(url)
  const got = await run(['help', '理由'])
  assert.doesNotMatch(got.stdout + got.stderr, /s3cret/)
})

test('構文が正しい', () => {
  execFileSync(process.execPath, ['--check', CLI])
})

test('マシン名が長すぎたら、呼び出しを作らない', () => {
  const config = { AGENT_NOTIFIER_MACHINE: 'a'.repeat(81) }
  assert.equal(buildCall('理由', { agent: null, env: {}, config, cwd: '/x', workspace: null }), null)
})
