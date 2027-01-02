import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseUsage, usageAlerts, withoutUnsent, type Alerted, type UsageAccount } from '../src/usage.ts'

const claude = {
  name: 'claude',
  plan: 'Max',
  windows: [
    { label: '5h', scope: null, used: 12, resets_at: 1797164682000 },
    { label: '7d', scope: 'Fable', used: 41.4, resets_at: 1797616800000 },
  ],
  extras: [{ label: 'credits', value: '62,274' }],
}

test('契約と枠を、決まった形にそろえる', () => {
  assert.deepEqual(parseUsage({ accounts: [claude] }), [claude])
})

test('利用枠の文字列を絵文字の途中で切らない', () => {
  const name = 'a'.repeat(79)
  const accounts = [{ name: name + '😀', plan: name.slice(1) + '😀' }]
  const account = parseUsage({ accounts })![0]!
  assert.equal(account.name, name)
  assert.equal(account.plan, accounts[0]!.plan)
})

test('省かれた項目は null や空にそろえる', () => {
  assert.deepEqual(parseUsage({ accounts: [{ name: 'codex', windows: [{ label: '7d', used: 16 }] }] }), [
    { name: 'codex', plan: null, windows: [{ label: '7d', scope: null, used: 16, resets_at: null }], extras: [] },
  ])
})

test('使った割合は 0 以上に収め、上は切らない（超過を見せるため）', () => {
  const of = (used: unknown) => parseUsage({ accounts: [{ name: 'a', windows: [{ label: '7d', used }] }] })?.[0]?.windows[0]?.used
  assert.equal(of(-5), 0)
  assert.equal(of(130), 130)
})

test('枠がリセットされる時刻は整数にそろえる（端末が整数として読むため）', () => {
  const got = parseUsage({ accounts: [{ name: 'a', windows: [{ label: '7d', used: 1, resets_at: 1797616800123.5 }] }] })
  assert.equal(got?.[0]?.windows[0]?.resets_at, 1797616800124)
})

test('名前の無い契約と、形の合わない枠は捨てる', () => {
  const got = parseUsage({
    accounts: [{ windows: [] }, { name: 'a', windows: [{ label: '7d' }, { used: 3 }, { label: '5h', used: 'x' }, null] }],
  })
  assert.deepEqual(got, [{ name: 'a', plan: null, windows: [], extras: [] }])
})

test('形の合わない入力は受け付けない', () => {
  assert.equal(parseUsage(null), null)
  assert.equal(parseUsage({}), null)
  assert.equal(parseUsage({ accounts: 'x' }), null)
})

test('同じ内容は、同じ文字列になる（変わったときだけ書くため）', () => {
  const again = { extras: claude.extras, windows: claude.windows, plan: claude.plan, name: claude.name, updatedAt: 123 }
  assert.equal(JSON.stringify(parseUsage({ accounts: [again] })), JSON.stringify(parseUsage({ accounts: [claude] })))
})

const HOUR = 3600_000
const at = 1797140000000
const one = (used: number, extra: Record<string, unknown> = {}) =>
  parseUsage({ accounts: [{ name: 'claude', windows: [{ label: '5h', used, resets_at: at + 2 * HOUR, ...extra }] }] })!
/** 数字を順に届けて、そのたびに出た通知の題を並べる */
function titles(...steps: UsageAccount[][]): string[][] {
  let alerted: Alerted = {}
  return steps.map((accounts) => {
    const result = usageAlerts(alerted, accounts, at)
    alerted = result.alerted
    return result.alerts.map((n) => n.title)
  })
}

test('数字の時刻と、そのまま信じてはいけない事情を持てる', () => {
  const got = parseUsage({ accounts: [{ name: 'claude', windows: [], notice: 'last-known numbers', updated_at: 1797140000123.4 }] })
  assert.deepEqual(got, [{ name: 'claude', plan: null, windows: [], extras: [], notice: 'last-known numbers', updated_at: 1797140000123 }])
})

test('枠が残り少なくなったときと、使い切ったときに通知する', () => {
  assert.deepEqual(usageAlerts({}, one(91), at).alerts, [
    { kind: 'wait', title: '[90%] claude 5h', body: 'リセットまで 2 時間', url: '', session_id: 'usage:claude:5h' },
  ])
  assert.deepEqual(usageAlerts({}, one(100), at).alerts, [
    { kind: 'wait', title: '[100%] claude 5h', body: '枠を使い切りました。リセットまで 2 時間', url: '', session_id: 'usage:claude:5h' },
  ])
  assert.deepEqual(usageAlerts({}, one(89), at).alerts, [])
})

test('契約名や枠に区切り文字があっても通知と通知済みの記録を分ける', () => {
  const accounts = parseUsage({ accounts: [
    { name: 'x:5h', windows: [{ label: '7d', used: 91 }] },
    { name: 'x%3A5h', windows: [{ label: '7d', used: 91 }] },
    { name: 'x', windows: [{ label: '5h', scope: '7d', used: 91 }, { label: '5h:7d', used: 91 }] },
  ] })!
  const { alerts, alerted } = usageAlerts({}, accounts, at)
  assert.equal(new Set(alerts.map((n) => n.session_id)).size, 4)
  assert.deepEqual(usageAlerts(alerted, accounts, at).alerts, [])
})

test('同じ枠では、しきい値ごとに 1 回だけ通知する', () => {
  assert.deepEqual(titles(one(85), one(91), one(96), one(100), one(100)), [[], ['[90%] claude 5h'], [], ['[100%] claude 5h'], []])
})

test('数字が古い控えに戻って、もう一度しきい値を越えても、通知を繰り返さない', () => {
  assert.deepEqual(titles(one(91), one(89), one(91)), [['[90%] claude 5h'], [], []])
})

test('枠がリセットされたあとにしきい値を越えたら、もう一度通知する', () => {
  const next = (used: number) => one(used, { resets_at: at + 7 * HOUR })
  assert.deepEqual(titles(one(100), next(3), next(92)), [['[100%] claude 5h'], [], ['[90%] claude 5h']])
})

test('リセットの時刻の分からない枠は、割合が大きく下がったらリセットされたとみなす', () => {
  const blind = (used: number) => one(used, { resets_at: null })
  assert.deepEqual(titles(blind(95), blind(88), blind(95), blind(10), blind(95)), [['[90%] claude 5h'], [], [], [], ['[90%] claude 5h']])
})

test('見えなくなった枠の通知の記録は、枠がリセットされる時刻まで残す', () => {
  assert.deepEqual(titles(one(95), [], one(95)), [['[90%] claude 5h'], [], []])
  const gone = usageAlerts({ 'claude:5h': { level: 90, resets_at: at - 1 } }, [], at)
  assert.deepEqual(gone.alerted, {})
})

test('対象のある枠は題に対象を出し、リセットの時刻が無ければ本文から省く', () => {
  const scoped = one(100, { scope: 'Fable', resets_at: null })
  assert.deepEqual(usageAlerts({}, scoped, at).alerts, [
    { kind: 'wait', title: '[100%] claude 5h Fable', body: '枠を使い切りました', url: '', session_id: 'usage:claude:5h:Fable' },
  ])
})

test('リセットの時刻を過ぎたままの古い数字では、通知を繰り返さない', () => {
  const stale: UsageAccount[] = [{ name: 'claude', plan: null, windows: [{ label: '5h', scope: null, used: 94, resets_at: 1000 }], extras: [] }]
  let alerted: Alerted = {}
  const counts = [500, 2000, 3000, 4000].map((now) => {
    const result = usageAlerts(alerted, stale, now)
    alerted = result.alerted
    return result.alerts.length
  })
  assert.deepEqual(counts, [1, 0, 0, 0])
})

test('端末へ送れなかった通知は、通知済みにしない', () => {
  const accounts: UsageAccount[] = [
    { name: 'claude', plan: null, windows: [{ label: '5h', scope: null, used: 100, resets_at: 9000 }], extras: [] },
    { name: 'codex', plan: null, windows: [{ label: '5h', scope: null, used: 91, resets_at: 9000 }], extras: [] },
  ]
  const before: Alerted = { 'claude:5h': { level: 90, resets_at: 9000 } }
  const { alerts, alerted } = usageAlerts(before, accounts, 1000)
  assert.equal(alerts.length, 2)
  const kept = withoutUnsent(before, alerted, alerted, alerts)
  assert.deepEqual(kept, before)
  // 次に数字が届いたら、もう一度通知する
  assert.equal(usageAlerts(kept, accounts, 2000).alerts.length, 2)
  assert.deepEqual(withoutUnsent(before, alerted, alerted, []), alerted)
  // 送っているあいだに、ほかの POST が書き換えた枠には触らない
  const current: Alerted = { ...alerted, 'codex:5h': { level: 100, resets_at: 9000 } }
  assert.deepEqual(withoutUnsent(before, alerted, current, alerts), { ...before, 'codex:5h': { level: 100, resets_at: 9000 } })
})

test('1 回の POST に同じ枠が 2 つ入っていても、通知は、多いほうの 1 件だけにする', () => {
  const twice = (...used: number[]) =>
    parseUsage({ accounts: [{ name: 'claude', windows: used.map((u) => ({ label: '5h', used: u, resets_at: at + 2 * HOUR })) }] })!
  assert.deepEqual(titles(twice(90, 90), twice(90, 90)), [['[90%] claude 5h'], []])
  assert.deepEqual(titles(twice(90, 100), twice(90, 100)), [['[100%] claude 5h'], []])
  // 使った割合が同じなら、リセットの時刻が後のほう（新しい枠）で、枠がリセットされたかを見る（届いた順で変わらない）
  for (const resets of [[null, at + 9 * HOUR], [at + 9 * HOUR, null], [at + HOUR, at + 9 * HOUR], [at + 9 * HOUR, at + HOUR]]) {
    const accounts = parseUsage({ accounts: [{ name: 'claude', windows: resets.map((resets_at) => ({ label: '5h', used: 90, resets_at })) }] })!
    assert.equal(usageAlerts({ 'claude:5h': { level: 90, resets_at: at + HOUR } }, accounts, at).alerts.length, 1)
  }
  // 同じ名前の契約が 2 つあるときも同じ
  assert.deepEqual(titles([...one(90), ...one(95)]), [['[90%] claude 5h']])
})

test('リセット予定が数分先に直った枠は、前の予定を過ぎても通知を繰り返さない', () => {
  const original = usageAlerts({}, one(91), at)
  const later = one(93, { resets_at: at + 2 * HOUR + 300_000 })
  for (const correction of [at + HOUR, at + 2 * HOUR + 1]) {
    const corrected = usageAlerts(original.alerted, later, correction)
    const after = usageAlerts(corrected.alerted, later, at + 2 * HOUR + 2)
    assert.deepEqual(usageAlerts(after.alerted, later, at + 2 * HOUR + 3).alerts, [])
  }
})

test('新しい枠の通知を送れなかったとき、前の枠の通知済みの記録を新しい枠に移さない', () => {
  const before = usageAlerts({}, one(100), at).alerted
  const accounts = one(91, { resets_at: at + 7 * HOUR })
  const { alerts, alerted } = usageAlerts(before, accounts, at)
  const kept = withoutUnsent(before, alerted, alerted, alerts)
  assert.equal(usageAlerts(kept, accounts, at).alerts.length, 1)
})

test('共通表の使用率と残り時間で通知する', () => {
  const now = 1_800_000_000_000
  const cases = (name: string) => JSON.parse(readFileSync(new URL(`../../hooks/test/${name}-cases.json`, import.meta.url), 'utf8'))
  const alert = (used: number, seconds: number) => usageAlerts({}, [{
    ...claude, windows: [{ label: '5h', scope: null, used, resets_at: now + seconds * 1000 }],
  }], now).alerts[0]
  for (const { used, alert: expected } of cases('usage').levels) {
    assert.equal(alert(used, 60)?.title ?? null, expected === null ? null : `[${expected}%] claude 5h`)
  }
  for (const { seconds, notice } of cases('duration')) {
    assert.equal(alert(95, seconds)?.body ?? null, notice === null ? null : `リセットまで ${notice}`)
  }
})
