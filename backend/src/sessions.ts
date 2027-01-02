// 出来事を D1 のセッションの行に反映する。

import { stateAfter, type HookEvent, type State } from './events.ts'
import { notifyData, syncData } from './messages.ts'
import type { Notification } from './notification.ts'

/** D1 のうち、ここで使う部分。テストでは同じ形の SQLite を渡す */
export interface Statement {
  bind(...values: unknown[]): Statement
}
export interface Database {
  prepare(sql: string): Statement
  batch(statements: Statement[]): Promise<{ results?: unknown[] }[]>
}

export interface SessionRow {
  session_id: string
  machine: string
  machine_color: string | null
  agent: string | null
  workspace: string | null
  name: string | null
  cwd: string
  url: string | null
  state: State
  since: number
}

/** 生きていると分かったセッションの行を、延命のために書き直す間隔。出来事のたびに書くと D1 の書き込みが増える */
const KEEP_ALIVE_EVERY_MS = 24 * 3600 * 1000

interface SessionKey {
  machine: string
  agent: string
  session_id: string
}

const SAME_SESSION = 'session_id = ?1 AND machine = ?2 AND agent = ?3'
const keyValues = ({ session_id, machine, agent }: SessionKey) => [session_id, machine, agent]

/**
 * 端末へ送る、失われてはいけない知らせ（通知と、端末に残っている通知を消す知らせ）。
 * 出来事の反映と同じトランザクションで行に書き、送れたら消す。途中で処理が止まっても、見回りが送る。
 * 1 つのセッションに残すのは、最後の出来事の知らせだけ（前の通知は用済みになる）
 */
export interface Pending extends SessionKey {
  /** 書いてある表。`absent_sessions` は、一覧から消えたセッションの分 */
  table: 'sessions' | 'absent_sessions'
  /** 書いてある値。Unsent の JSON */
  json: string
}

/** Pending の中身 */
export interface Unsent {
  /** FCM の data */
  data: Record<string, string>
  /** これより前には、見回りが送らない時刻（ミリ秒） */
  not_before: number
  /** 一時的な失敗で送り直す端末の ID。まだ試していなければ全端末 */
  devices?: string[]
}

/** 送っている最中の知らせを、（ほかの）見回りに送らせない長さ */
export const SENDING_MS = 60_000

export interface Applied {
  /** 出来事のあとの状態。セッションが終わったとき、出来事を反映しなかったときは null */
  state: State | null
  /** 出来事を反映したか。もっと新しい出来事が先に届いていたら false で、通知も出さない */
  applied: boolean
  /** 一覧に出る内容が変わったか。ほかのセッションが消えただけのときも true */
  changed: boolean
  /** この出来事のセッションの、一覧に出る内容が変わったか */
  selfChanged: boolean
  /** この出来事の、失われてはいけない知らせ。無ければ null */
  own: Pending | null
  /** この出来事で一覧から消えた、ほかのセッションの、確認待ちの通知を消す知らせ */
  others: Pending[]
  /** この出来事で一覧から消えたセッション。出来事のセッション自身と、落ちていたセッション */
  ended: string[]
  /** もとになった出来事。ID が送られなければ、ここで決めたもの */
  origin: { id: string; at: number; seq: number }
}

/** 本人が対応するまで端末に残る通知を出した行か。種類を残していない行（この列ができる前のもの）は、残っているものとして扱う */
export const HAS_NOTICE = "(event IS NULL OR event IN ('wait', 'fail'))"

/**
 * 次の出来事で、端末の通知を消す知らせが要る行か。
 * 送れたと分かっていない知らせがあるときも、端末にはその前の通知が残っているかもしれない
 */
const OWES_CLEAR = `(${HAS_NOTICE} OR unsent IS NOT NULL)`

const rowsOf = <T>(result: { results?: unknown[] } | undefined): T[] => (result?.results ?? []) as T[]

/**
 * 出来事を反映する。`notification` は、反映したときに出す通知。
 *
 * 届いた順ではなく、フックの側で起きた順（`at`）で反映する。フックは cmux に聞いてから送るので、
 * 続けて起きた出来事は、届く順が入れ替わることがある。
 * 生きているセッションの一覧も、取った時刻より後に出来事が届いた行は消さない。
 */
export async function applyEvent(db: Database, event: HookEvent, now: number, notification: Notification | null = null): Promise<Applied> {
  const key = { machine: event.machine, agent: event.agent ?? '', session_id: event.session_id }
  const identity = keyValues(key)
  const at = event.at ?? now
  const state = stateAfter(event.event)
  // フックは、応答を受け取れなかった出来事を送り直す。同じ出来事を 2 回反映して、通知を 2 回出さないように、
  // 行に残した ID と同じものは反映しない。ID を送らない古いフックの出来事は、種類と時刻が同じなら送り直しとみなす
  const id = event.id ?? `${event.event}:${at}`
  const seq = event.seq ?? 0
  const origin = { id, at, seq }
  const pending = (data: Record<string, string>) => JSON.stringify({ data, not_before: now + SENDING_MS } satisfies Unsent)
  const notice = notification && pending(notifyData(notification, origin))
  const clear = pending(syncData(event, state ?? 'ended', origin))

  /**
   * この出来事を、もう反映したか。`event_ids` には、最後に反映した時刻の出来事だけが入っている。
   * 時刻を送らない出来事は、送り直すと時刻が変わるので、時刻は比べない
   */
  const seen = (idParam: string) =>
    `(sessions.event_id IS ${idParam} OR EXISTS (SELECT 1 FROM json_each(COALESCE(sessions.event_ids, '[]')) WHERE value = ${idParam}))`
  /** 同じ時刻に反映した出来事の ID に、この出来事を足す */
  const addId = (idParam: string, atParam: string) =>
    `CASE WHEN sessions.event_at = ${atParam} THEN json_insert(COALESCE(sessions.event_ids, json_array(sessions.event_id)), '$[#]', ${idParam}) ELSE json_array(${idParam}) END`
  // 時刻の無い出来事は、セッションの行が消えても ID で見分ける。生存一覧も含め、同じバッチの最後にだけ ID を記録する
  const untimed = event.at === null && event.id !== null
  const fresh = untimed ? 'AND NOT EXISTS (SELECT 1 FROM untimed_events WHERE session_id = ? AND machine = ? AND agent = ? AND event_id = ?)' : ''
  const receipt = untimed ? [...identity, id] : []

  /** 行の無いセッションに、この時刻までの出来事が届いたことを残す */
  const absent = (select: string, ...values: unknown[]) =>
    db
      .prepare(
        `INSERT INTO absent_sessions (session_id, machine, agent, event_at, event_seq, unsent) ${select} ${fresh}
         ON CONFLICT(machine, agent, session_id) DO UPDATE SET event_at = excluded.event_at, event_seq = excluded.event_seq,
           unsent = COALESCE(excluded.unsent, unsent)
         WHERE (event_at, event_seq) <= (excluded.event_at, excluded.event_seq)
         RETURNING machine, agent, session_id, unsent`,
      )
      .bind(...values, ...receipt)

  // 前の内容の読み取りも、書き込みと同じバッチ（1 つのトランザクション）に入れる。
  // 別々に読むと、同時に届いた出来事どうしで、変わったかどうかを見誤る
  const writes: Statement[] = [
    db.prepare(`SELECT state, NULLIF(agent, '') AS agent, workspace, name, cwd, url, machine, machine_color FROM sessions WHERE ${SAME_SESSION}`).bind(...identity),
  ]
  if (state === null) {
    writes.push(
      // 行を消す前に、端末の通知を消す知らせが要るかを見る
      absent(
        `SELECT ?1, ?2, ?3, ?4, ?5, (SELECT CASE WHEN ${OWES_CLEAR} THEN ?6 END FROM sessions WHERE ${SAME_SESSION} AND (event_at, event_seq) <= (?4, ?5)) WHERE true`,
        ...identity, at, seq, clear,
      ),
      db.prepare(`DELETE FROM sessions WHERE ${SAME_SESSION} AND (event_at, event_seq) <= (?4, ?5) ${fresh} RETURNING session_id`)
        .bind(...identity, at, seq, ...receipt),
    )
  } else if (event.event === 'resume') {
    // 開始のあとに入力や確認待ちより先に再開が届くことがある。終了や失敗のあとに遅れて届いた再開では、手番を実行中に戻さない
    const resumes = (then: string, otherwise: string) => `CASE WHEN state = 'waiting' OR event = 'start' THEN ${then} ELSE ${otherwise} END`
    writes.push(
      // 行がまだ無いとき（その前の出来事が届いていない）も、同じように時刻を残す
      absent(`SELECT ?1, ?2, ?3, ?4, ?5, NULL WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE ${SAME_SESSION})`, ...identity, at, seq),
      db
        .prepare(
          `UPDATE sessions SET state = ${resumes('?6', 'state')}, since = ${resumes('?7', 'since')}, updated_at = ?7, event_at = ?4, event_seq = ?5,
             event_ids = ${addId('?8', '?4')}, event_id = ${resumes('?8', 'event_id')}, event = ${resumes('?9', 'event')},
             unsent = CASE WHEN state = 'waiting' THEN ?10 ELSE unsent END
           WHERE ${SAME_SESSION} AND (event_at, event_seq) <= (?4, ?5) AND NOT ${seen('?8')} ${fresh} RETURNING session_id, state, unsent`,
        )
        .bind(...identity, at, seq, state, now, id, event.event, clear, ...receipt),
    )
  } else {
    writes.push(
      db.prepare('SELECT 1 WHERE false'),
      db
        .prepare(
          // ワークスペースの名前は、急いで送る出来事（本人が止めたとき）には付いてこない。そのときは前の名前を残す
          `INSERT INTO sessions (session_id, machine, agent, workspace, name, cwd, url, state, since, updated_at, event_at, event_id, event_ids, event, unsent, machine_color, event_seq)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, ?10, ?11, json_array(?11), ?12, ?13, ?15, ?16
           WHERE NOT EXISTS (SELECT 1 FROM absent_sessions WHERE ${SAME_SESSION} AND (event_at, event_seq) >= (?10, ?16)) ${fresh}
           ON CONFLICT(machine, agent, session_id) DO UPDATE SET
             machine_color = excluded.machine_color,
             workspace = COALESCE(excluded.workspace, sessions.workspace), name = excluded.name,
             cwd = excluded.cwd, url = excluded.url, updated_at = excluded.updated_at, event_at = excluded.event_at, event_seq = excluded.event_seq,
             unsent = CASE WHEN ?13 IS NOT NULL THEN ?13 WHEN ${OWES_CLEAR} THEN ?14 END,
             event_ids = ${addId('?11', '?10')}, event_id = excluded.event_id, event = excluded.event,
             since = CASE WHEN sessions.state = excluded.state THEN sessions.since ELSE excluded.since END,
             state = excluded.state
           WHERE (excluded.event_at, excluded.event_seq) >= (sessions.event_at, sessions.event_seq) AND NOT ${seen('?11')}
           RETURNING session_id, state, unsent`,
        )
        .bind(...identity, event.workspace, event.name, event.cwd, event.url, state, now, at, id, event.event, notice, clear, event.machine_color, seq, ...receipt),
    )
  }

  // そのマシンでもう動いていないセッション（落ちて、終了の出来事を送れなかったもの）を消す。
  // 一覧はエージェントごとに届くので、一覧のあるエージェントの行だけを突き合わせる。
  // 消す行は、明示的に終わったセッションと同じく、時刻と、端末の通知を消す知らせを残す
  const removals: number[] = []
  const takenAt = event.alive_at ?? at
  const reconcile = (agent: string, alive: string[]) => {
    // ほかのセッションの出来事に付いた一覧も、同じマシンとエージェントなら、最後に取ったものだけを使う
    const current = `machine = ?2 AND agent = ?3
      AND NOT EXISTS (SELECT 1 FROM alive_lists WHERE machine = ?2 AND agent = ?3 AND taken_at >= ?5)`
    // 出来事のあとに一覧を取るので、送信元自身は一覧に無くても消さない
    const sender = agent === key.agent ? event.session_id : ''
    const gone = `${current} AND session_id != ?1 AND event_at < ?5 AND session_id NOT IN (SELECT value FROM json_each(?4))`
    const args = [event.machine, agent, JSON.stringify(alive), takenAt]
    writes.push(
      absent(
        `SELECT session_id, machine, agent, ?5, ?6, CASE WHEN ${OWES_CLEAR} THEN json_set(?7, '$.data.session_id', session_id) END FROM sessions WHERE ${gone}`,
        sender,
        ...args,
        seq,
        pending(syncData({ machine: event.machine, agent, session_id: '' }, 'ended', { ...origin, at: takenAt })),
      ),
    )
    removals.push(writes.length)
    writes.push(
      db.prepare(`DELETE FROM sessions WHERE ${gone} ${fresh} RETURNING session_id`).bind(sender, ...args, ...receipt),
      // 出来事は無いが生きているセッションが、古い行として消されないようにする
      db.prepare(`UPDATE sessions SET updated_at = ?1 WHERE ${current} AND updated_at < ?6
                  AND session_id IN (SELECT value FROM json_each(?4)) ${fresh}`).bind(now, ...args, now - KEEP_ALIVE_EVERY_MS, ...receipt),
      db.prepare(`INSERT INTO alive_lists (machine, agent, taken_at) SELECT ?, ?, ? WHERE true ${fresh}
                  ON CONFLICT(machine, agent) DO UPDATE SET taken_at = excluded.taken_at WHERE taken_at < excluded.taken_at`)
        .bind(event.machine, agent, takenAt, ...receipt),
    )
  }
  const lists = Object.entries(event.alive ?? {})
  for (const [agent, alive] of lists) reconcile(agent, alive)
  // エージェントを送らない古いフックが作った行は、届いた一覧がすべて有効で、どの一覧にも無ければ消す
  if (lists.length > 0 && !event.alive_incomplete) reconcile('', lists.flatMap(([, alive]) => alive))

  if (untimed) {
    writes.push(db.prepare('INSERT INTO untimed_events (session_id, machine, agent, event_id, received_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
      .bind(...receipt, now))
  }
  const results = await db.batch(writes)
  type Shown = Pick<SessionRow, 'state' | 'agent' | 'workspace' | 'name' | 'cwd' | 'url' | 'machine' | 'machine_color'>
  const current = rowsOf<Shown>(results[0])[0] ?? null
  const written = rowsOf<{ session_id: string; state?: State; unsent?: string | null }>(results[2])[0]
  const applied = written !== undefined
  const after = applied ? (written.state ?? null) : null
  const kept = rowsOf<{ unsent: string | null }>(state === null ? results[1] : results[2])[0]?.unsent
  // 前から残っている知らせ（ほかの処理が送っている最中のもの）は、ここでは送らない
  const own: Pending | null =
    applied && kept && (kept === notice || kept === clear)
      ? { table: state === null ? 'absent_sessions' : 'sessions', ...key, json: kept }
      : null
  const others = removals.flatMap((i) =>
    rowsOf<SessionKey & { unsent: string | null }>(results[i - 1]).flatMap(({ unsent, ...source }): Pending[] =>
      // 前に消えたときの知らせが残っていたら、見回りに任せる（送ってよい時刻がまだ来ていないかもしれない）
      unsent === null || (JSON.parse(unsent) as Unsent).data.event_id !== id ? [] : [{ table: 'absent_sessions', ...source, json: unsent }],
    ),
  )
  const ended = [
    ...(state === null && applied ? [event.session_id] : []),
    ...removals.flatMap((i) => rowsOf<{ session_id: string }>(results[i]).map((row) => row.session_id)),
  ]
  const shown = (row: Shown) => JSON.stringify([row.state, row.agent, row.workspace, row.name, row.cwd, row.url, row.machine, row.machine_color])
  const selfChanged =
    applied &&
    (after === null ||
      current === null ||
      shown(current) !==
        shown({
          ...event,
          state: after,
          workspace: event.workspace ?? current.workspace,
          // 再開は状態だけを変える
          ...(event.event === 'resume' ? { ...current, state: after } : {}),
        }))
  const changed = selfChanged || own !== null || ended.length > 0
  return { state: after, applied, changed, selfChanged, own, others, ended, origin }
}

/** 知らせを書き換える（null なら、用済みとして消す）。読んだときから変わっていれば、何もせず null */
export async function replacePending(db: Database, pending: Pending, next: Unsent | null): Promise<Pending | null> {
  const json = next && JSON.stringify(next)
  const [written] = await db.batch([
    db
      .prepare(`UPDATE ${pending.table} SET unsent = ?4 WHERE ${SAME_SESSION} AND unsent = ?5 RETURNING session_id`)
      .bind(...keyValues(pending), json, pending.json),
  ])
  return rowsOf(written).length > 0 && json ? { ...pending, json } : null
}

/** 知らせがまだ要るか。次の出来事を反映したか、送り終えていたら false */
export async function isPending(db: Database, pending: Pending): Promise<boolean> {
  const [found] = await db.batch([db.prepare(`SELECT 1 FROM ${pending.table} WHERE ${SAME_SESSION} AND unsent = ?4`).bind(...keyValues(pending), pending.json)])
  return rowsOf(found).length > 0
}

/** 送れたと分かっていない知らせ */
export async function allPending(db: Database, since: number): Promise<Pending[]> {
  const tables = ['sessions', 'absent_sessions'] as const
  const found = await db.batch(tables.map((table) => {
    const time = table === 'sessions' ? 'updated_at' : 'event_at'
    return db.prepare(`SELECT machine, agent, session_id, unsent AS json FROM ${table} WHERE unsent IS NOT NULL AND ${time} >= ?`).bind(since)
  }))
  return tables.flatMap((table, i) => rowsOf<SessionKey & { json: string }>(found[i]).map((row) => ({ table, ...row })))
}

/** 行の無いセッションの記録を残す長さ。出来事が遅れて届くのは、長くても送信の期限（数秒）のあいだ */
const ABSENT_FOR_MS = 24 * 3600 * 1000

/** 古くなった行を消す。出来事が届かなくなったセッションと、行の無いセッションの記録 */
export const sweep = (db: Database, now: number, staleAfterMs: number): Promise<unknown> =>
  db.batch([
    db.prepare('DELETE FROM untimed_events WHERE received_at < ?').bind(now - ABSENT_FOR_MS),
    db.prepare('DELETE FROM sessions WHERE updated_at < ?').bind(now - staleAfterMs),
    // まだ届いていない知らせがあれば、行と同じ長さまで残す
    db.prepare('DELETE FROM absent_sessions WHERE event_at < ?1 AND (unsent IS NULL OR event_at < ?2)').bind(now - ABSENT_FOR_MS, now - staleAfterMs),
  ])
