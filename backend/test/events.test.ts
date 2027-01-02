import assert from 'node:assert/strict'
import { test } from 'node:test'
import { callNotification, notificationFor, orderSessions, parseEvent, parseCall, stateAfter, type CallRequest, type HookEvent, clip } from '../src/events.ts'

const base: HookEvent = {
  id: null,
  machine: 'MacBook',
  agent: 'claude',
  session_id: 's1',
  event: 'stop',
  cwd: '/somewhere/factory',
  workspace: 'Factory kitting',
  name: '通知の実装',
  url: 'https://claude.ai/code/session_01X',
  message: '3 本ともマージしました。',
  turn_seconds: 600,
  at: null,
  alive: null,
}

test('手番の状態は、起きたことから決まる', () => {
  assert.equal(stateAfter('start'), 'idle')
  assert.equal(stateAfter('prompt'), 'working')
  assert.equal(stateAfter('wait'), 'waiting')
  assert.equal(stateAfter('resume'), 'working')
  assert.equal(stateAfter('stop'), 'idle')
  assert.equal(stateAfter('fail'), 'idle')
  assert.equal(stateAfter('end'), null)
})

test('長くかかった手番の終わりは、最後の発言を付けて知らせる', () => {
  assert.deepEqual(notificationFor(base, 1), {
    kind: 'done',
    title: '[DONE] Factory kitting',
    body: '3 本ともマージしました。',
    url: 'https://claude.ai/code/session_01X',
    session_id: 's1',
    machine: 'MacBook',
    agent: 'claude',
  })
})

test('短い手番の終わりは知らせない', () => {
  assert.equal(notificationFor({ ...base, turn_seconds: 20 }, 1), null)
})

test('長さの分からない手番の終わりは知らせる', () => {
  assert.notEqual(notificationFor({ ...base, turn_seconds: null }, 1), null)
})

test('確認待ちは必ず知らせる', () => {
  const got = notificationFor({ ...base, event: 'wait', message: 'Claude needs your permission to use Bash', turn_seconds: 3 }, 1)
  assert.equal(got?.kind, 'wait')
  assert.equal(got?.title, '✋ [WAIT] Factory kitting')
})

test('入力、再開、開始、終了は知らせない', () => {
  for (const event of ['prompt', 'resume', 'start', 'end'] as const) {
    assert.equal(notificationFor({ ...base, event }, 1), null)
  }
})

test('ワークスペースが無ければ、ディレクトリ名を題にする', () => {
  assert.equal(notificationFor({ ...base, workspace: null }, 1)?.title, '[DONE] factory')
})

test('ワークスペース名が空白だけなら一覧と同じディレクトリ名を題にする', () => {
  assert.equal(notificationFor({ ...base, workspace: '  \t', cwd: '/a/b/' }, 1)?.title, '[DONE] b')
})

test('ルートディレクトリでは一覧と同じ / を題にする', () => {
  assert.equal(notificationFor({ ...base, workspace: null, cwd: '/' }, 2)?.title, '[DONE] / · MacBook')
})

test('マシンが 2 台以上あるときだけ、題にマシン名を付ける', () => {
  assert.equal(notificationFor(base, 2)?.title, '[DONE] Factory kitting · MacBook')
})

test('長い本文は切り、空白をまとめる', () => {
  const got = notificationFor({ ...base, message: 'あ'.repeat(1000) }, 1)
  assert.equal(got?.body.length, 300)
  assert.ok(got?.body.endsWith('…'))
  assert.equal(notificationFor({ ...base, message: 'a\n\n  b' }, 1)?.body, 'a b')
})

test('出来事の本文は先頭の空白と改行を除いてから切り詰める', () => {
  const event = parseEvent({ ...base, message: ' \n'.repeat(2000) + '終わりました' })!
  assert.equal(notificationFor(event, 1)?.body, '終わりました')
})

test('Remote Control につながっていなければ、開く先は空', () => {
  assert.equal(notificationFor({ ...base, url: null }, 1)?.url, '')
})

test('確認待ち、実行中、待機の順に並べ、同じ状態は新しいものを先にする', () => {
  const rows = [
    { session_id: 'a', state: 'idle', since: 5 },
    { session_id: 'b', state: 'working', since: 1 },
    { session_id: 'c', state: 'waiting', since: 2 },
    { session_id: 'd', state: 'working', since: 9 },
  ]
  assert.deepEqual(orderSessions(rows).map((r) => r.session_id), ['c', 'd', 'b', 'a'])
})

test('形の合わない入力は受け付けない', () => {
  assert.equal(parseEvent(null), null)
  assert.equal(parseEvent({ machine: 'm', session_id: 's', event: 'bogus', cwd: '/x' }), null)
  assert.equal(parseEvent({ machine: '', session_id: 's', event: 'stop', cwd: '/x' }), null)
})

test('省かれた項目は null にそろえる', () => {
  assert.deepEqual(parseEvent({ machine: 'm', session_id: 's', event: 'prompt', cwd: '/x' }), {
    id: null,
    machine: 'm',
    machine_color: null,
    agent: null,
    session_id: 's',
    event: 'prompt',
    at: null,
    cwd: '/x',
    workspace: null,
    name: null,
    url: null,
    message: null,
    turn_seconds: null,
    alive: null,
  })
})

test('生きているセッションの一覧は、エージェントごとに受け取る', () => {
  const raw = { machine: 'm', session_id: 's', event: 'prompt', cwd: '/x' }
  assert.deepEqual(parseEvent({ ...raw, alive: { claude: ['a'], codex: [] } })?.alive, { claude: ['a'], codex: [] })
  // 形のおかしい一覧は、分かる分だけを使うと動いているセッションを消すので、丸ごと捨てる
  assert.deepEqual(parseEvent({ ...raw, alive: { claude: ['a', 3], codex: ['b'] } })?.alive, { codex: ['b'] })
  assert.equal(parseEvent({ ...raw, alive: { claude: [null] } })?.alive, null)
  assert.equal(parseEvent({ ...raw, alive: { 'Bad Agent': ['a'] } })?.alive, null)
  assert.equal(parseEvent({ ...raw, alive: ['a'] })?.alive, null)
})

test('出来事の時刻を受け取る', () => {
  const raw = { machine: 'm', session_id: 's', event: 'prompt', cwd: '/x' }
  assert.equal(parseEvent({ ...raw, at: 1797140000000.4 })?.at, 1797140000000)
  assert.equal(parseEvent({ ...raw, at: 'now' })?.at, null)
  assert.equal(parseEvent({ ...raw, at: -1 })?.at, null)
})

test('長すぎる項目は、切るか、受け取らない', () => {
  const raw = { machine: 'm', session_id: 's', event: 'stop', cwd: '/x' }
  assert.equal(parseEvent({ ...raw, workspace: 'あ'.repeat(1400) })?.workspace?.length, 120)
  assert.equal(parseEvent({ ...raw, session_id: 's'.repeat(201) }), null)
  assert.equal(parseEvent({ ...raw, machine: 'm'.repeat(81) }), null)
})

test('開かせる URL は https だけを通す', () => {
  const raw = { machine: 'm', session_id: 's', event: 'stop', cwd: '/x' }
  assert.equal(parseEvent({ ...raw, url: 'https://claude.ai/code/session_01X' })?.url, 'https://claude.ai/code/session_01X')
  for (const url of ['http://example.test/', 'intent://x#Intent;end', 'javascript:alert(1)', 'https://a b']) {
    assert.equal(parseEvent({ ...raw, url })?.url, null, url)
  }
  assert.equal(parseCall({ machine: 'm', cwd: '/x', message: '理由', url: 'file:///etc/passwd' })?.url, null)
})

test('開く URL にはホストが必要で、ASCII の 500 文字までを通す', () => {
  const limit = 'https://example.test/'.padEnd(500, 'a')
  assert.equal(parseEvent({ ...base, url: limit })?.url, limit)
  for (const url of ['https://', 'https:///', 'https:///x', 'https://?x', 'https://:443', 'https://example.test/あ', limit + 'a']) {
    assert.equal(parseEvent({ ...base, url })?.url, null, url)
    assert.equal(parseCall({ ...base, url })?.url, null, url)
  }
})

test('失敗で止まった手番は、短くても、対応が要るものとして知らせる', () => {
  assert.equal(stateAfter('fail'), 'idle')
  const got = notificationFor({ ...base, event: 'fail', message: 'API Error: 529', turn_seconds: 3 }, 1)
  assert.equal(got?.kind, 'wait')
  assert.equal(got?.title, '⚠️ [FAIL] Factory kitting')
  assert.equal(got?.body, 'API Error: 529')
  assert.equal(notificationFor({ ...base, event: 'fail', message: null }, 1)?.body, 'FAIL')
})

const helpNotification = (c: CallRequest, machineCount: number) => callNotification('help', c, machineCount, 'n1')

const help: CallRequest = {
  machine: 'mini',
  agent: null,
  cwd: '/somewhere/factory',
  workspace: 'Factory kitting',
  session_id: 's1',
  url: 'https://claude.ai/code/session_01X',
  message: '本番の DB に書く許可が要ります',
}

test('本人を呼ぶ通知は、理由を本文にして、題で見分けられる', () => {
  assert.deepEqual(helpNotification(help, 1), {
    kind: 'help',
    title: '🆘 [HELP] Factory kitting',
    body: '本番の DB に書く許可が要ります',
    url: 'https://claude.ai/code/session_01X',
    session_id: 's1',
    machine: 'mini',
  })
})

test('本人を呼ぶ通知は、マシンが 2 台以上あればマシン名を出す', () => {
  assert.equal(helpNotification(help, 2).title, '🆘 [HELP] Factory kitting · mini')
})

test('セッションの外から呼んだときは、マシンと場所でまとめ、ディレクトリ名を題にする', () => {
  const got = helpNotification({ ...help, session_id: null, workspace: null, url: null }, 1)
  assert.equal(got.session_id, 'help:mini:/somewhere/factory')
  assert.equal(got.title, '🆘 [HELP] factory')
  assert.equal(got.url, '')
})

test('知らせは、確認待ちと同じ目立たせ方で出し、1 つずつ別のまとまりにする', () => {
  assert.deepEqual(callNotification('note', help, 1, 'n1'), {
    kind: 'wait',
    title: '📣 [NOTE] Factory kitting',
    body: '本番の DB に書く許可が要ります',
    url: 'https://claude.ai/code/session_01X',
    session_id: 'note:n1',
  })
  // 同じセッションの確認待ち（まとまりはセッションの ID）と重ならないので、手番が終わっても消えず、上書きもしない
  assert.notEqual(callNotification('note', help, 1, 'n1').session_id, callNotification('note', help, 1, 'n2').session_id)
  assert.equal(callNotification('note', { ...help, session_id: null }, 2, 'n1').title, '📣 [NOTE] Factory kitting · mini')
})

test('本人を呼ぶ通知の本文は、長ければ切る', () => {
  assert.equal(helpNotification({ ...help, message: 'あ'.repeat(400) }, 1).body.length, 300)
})

test('呼び出しの理由は先頭の空白と改行を除いてから切り詰める', () => {
  const call = parseCall({ ...help, message: ' \n'.repeat(2000) + '許可が要ります' })
  assert.ok(call)
  assert.equal(helpNotification(call, 1).body, '許可が要ります')
})

test('呼ぶ内容は、マシン、場所、理由がそろっているものだけ受け取る', () => {
  assert.deepEqual(parseCall({ machine: 'mini', cwd: '/x', message: '理由' }), {
    machine: 'mini', agent: null, cwd: '/x', message: '理由', workspace: null, session_id: null, url: null,
  })
  assert.equal(parseCall({ machine: 'mini', cwd: '/x' }), null)
  assert.equal(parseCall({ machine: 'mini', cwd: '/x', message: '  \n ' }), null)
  assert.equal(parseCall({ cwd: '/x', message: '理由' }), null)
  assert.equal(parseCall(null), null)
})

test('マシンを表す色は、#rrggbb だけを受け取り、小文字にそろえる', () => {
  const raw = { machine: 'm', session_id: 's1', event: 'stop', cwd: '/x' }
  assert.equal(parseEvent({ ...raw, machine_color: '#F5A9C8' })?.machine_color, '#f5a9c8')
  for (const bad of [undefined, null, '', 'pink', '#fff', '#f5a9c8ff', 'f5a9c8', '#f5a9c8;', 12]) {
    assert.equal(parseEvent({ ...raw, machine_color: bad })?.machine_color, null, String(bad))
  }
})

test('エージェントの名前は形だけを見て受け取り、通知に付ける', () => {
  const raw = { machine: 'm', session_id: 's1', event: 'stop', cwd: '/x' }
  assert.equal(parseEvent({ ...raw, agent: 'codex' })?.agent, 'codex')
  assert.equal(parseEvent({ ...raw, agent: 'some-new-agent' })?.agent, 'some-new-agent')
  assert.equal(parseEvent(raw)?.agent, null)
  assert.equal(parseEvent({ ...raw, agent: 'Bad Name!' })?.agent, null)
  assert.equal(notificationFor({ ...base, agent: 'codex' }, 1)?.agent, 'codex')
  assert.equal('agent' in notificationFor({ ...base, agent: null }, 1)!, false)
})

test('呼び出しにも、呼んだエージェントを付ける', () => {
  const help = parseCall({ machine: 'm', cwd: '/x', message: '理由', agent: 'codex' })!
  assert.equal(help.agent, 'codex')
  assert.equal(helpNotification(help, 1).agent, 'codex')
  assert.equal('agent' in helpNotification(parseCall({ machine: 'm', cwd: '/x', message: '理由' })!, 1), false)
})

test('長い文字列を、絵文字の途中で切らない', () => {
  assert.equal(clip('a😀', 2), 'a')
  assert.equal(clip('a😀', 3), 'a😀')
})

test('出来事の ID は、無いものと形の合わないものを null にする', () => {
  const of = (id: unknown) => parseEvent({ machine: 'm', session_id: 's', event: 'stop', cwd: '/x', id })?.id
  assert.equal(of('0f3c9e3a-0000-4000-8000-000000000000'), '0f3c9e3a-0000-4000-8000-000000000000')
  for (const id of [undefined, null, '', 3, 'x'.repeat(65)]) assert.equal(of(id), null)
})

test('セッションの ID は、フックと同じ形のものだけを受け取る', () => {
  // `,` や `:` を通すと、端末がほかの通知のものと取り違える
  for (const session_id of ['a,b', 'machine:mini', 'usage:claude:5h', 'a b', 'あ']) {
    assert.equal(parseEvent({ machine: 'm', session_id, event: 'stop', cwd: '/x' }), null, session_id)
    // 呼び出しは、セッションの外から呼ばれたものとして出す
    assert.equal(parseCall({ machine: 'm', session_id, cwd: '/x', message: '理由' })?.session_id, null, session_id)
  }
  assert.equal(parseEvent({ machine: 'm', session_id: '0f3c_9e-3a', event: 'stop', cwd: '/x' })?.session_id, '0f3c_9e-3a')
})

test('項目がどれも上限まで長くても、FCM の上限（4096 バイト）に収まる', () => {
  const long = 'あ'.repeat(5000)
  const raw = {
    id: 'x'.repeat(64), machine: 'あ'.repeat(80), agent: 'a'.repeat(32), event: 'wait', cwd: `/${long}`, message: long, url: `https://${'a'.repeat(492)}`,
  }
  const size = (notification: object) => Buffer.byteLength(Object.entries({ type: 'notify', at: '1797140000000', event_id: raw.id, ...notification }).flat().join(''))
  for (const workspace of [long, null]) {
    const event = parseEvent({ ...raw, workspace, session_id: 's'.repeat(200) })!
    assert.ok(size(notificationFor(event, 2)!) <= 4096)
    for (const session_id of ['s'.repeat(200), null]) assert.ok(size(helpNotification(parseCall({ ...raw, workspace, session_id })!, 2)) <= 4096)
  }
  // 日本語の URL は、1 文字が 3 バイトになる
  assert.equal(parseEvent({ ...raw, session_id: 's', url: 'https://example.com/あ' })?.url, null)
})

test('セッション外の呼び出しはマシン名やディレクトリに区切り文字があっても区別する', () => {
  const key = (machine: string, cwd: string) => helpNotification({ ...help, machine, cwd, session_id: null }, 1).session_id
  assert.notEqual(key('mini:/x', '/y'), key('mini', '/x:/y'))
  assert.notEqual(key('mini:/x', '/y'), key('mini%3A/x', '/y'))
})

test('長いディレクトリからの呼び出しも、場所ごとに分ける', () => {
  const of = (cwd: string) => helpNotification(parseCall({ machine: 'm', cwd, message: '理由' })!, 1).session_id
  assert.notEqual(of(`/${'x'.repeat(500)}/a`), of(`/${'x'.repeat(500)}/b`))
  // 末尾が同じ、別の worktree
  assert.notEqual(of(`/a/${'x'.repeat(500)}`), of(`/b/${'x'.repeat(500)}`))
})

test('出来事の ID は、英数字、_、- だけを受け取る（端末が改行区切りで覚えるので、ほかの文字の ID は無いものとして扱う）', () => {
  const body = { machine: 'm', session_id: 's', event: 'prompt', cwd: '/x' }
  assert.equal(parseEvent({ ...body, id: '0b1c-2d_3E' })?.id, '0b1c-2d_3E')
  assert.equal(parseEvent({ ...body, id: 'a\nb' })?.id, null)
  assert.equal(parseEvent({ ...body, id: 'a,b' })?.id, null)
})
