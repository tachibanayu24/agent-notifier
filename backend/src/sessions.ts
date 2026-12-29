// 出来事を D1 のセッションの行に反映する。

import { stateAfter, type HookEvent, type State } from './events.ts'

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

export interface Applied {
  /** 出来事の ID。送られなければ、ここで決めたもの */
  id: string
  /** 出来事のあとの状態。セッションが終わったとき、出来事を反映しなかったときは null */
  state: State | null
  /** 出来事を反映したか。もっと新しい出来事が先に届いていたら false で、通知も出さない */
  applied: boolean
  /** 一覧に出る内容が変わったか */
  changed: boolean
  /** 端末に、このセッションの確認待ちか失敗の通知が残っていて、この出来事で用済みになったか */
  clearsNotice: boolean
  /** この出来事で一覧から消えたセッション。出来事のセッション自身と、落ちていたセッション */
  ended: string[]
}

/** 本人が対応するまで端末に残る通知を出す出来事か */
const leavesNotice = (event: string): boolean => event === 'wait' || event === 'fail'

const ids = (result: { results?: unknown[] } | undefined): string[] =>
  (result?.results ?? []).map((row) => (row as { session_id: string }).session_id)

/**
 * 出来事を反映する。
 *
 * 届いた順ではなく、フックの側で起きた順（`at`）で反映する。フックは cmux に聞いてから送るので、
 * 続けて起きた出来事は、届く順が入れ替わることがある。
 * 生きているセッションの一覧も、取った時刻より後に出来事が届いた行は消さない。
 */
export async function applyEvent(db: Database, event: HookEvent, now: number): Promise<Applied> {
  const at = event.at ?? now
  const state = stateAfter(event.event)
  // フックは、応答を受け取れなかった出来事を送り直す。同じ出来事を 2 回反映して、通知を 2 回出さないように、
  // 行に残した ID と同じものは反映しない。ID を送らない古いフックの出来事は、種類と時刻が同じなら送り直しとみなす
  const id = event.id ?? `${event.event}:${at}`
  /** 行の無いセッションに、この時刻までの出来事が届いたことを残す */
  const absent = (select: string, ...values: unknown[]) =>
    db
      .prepare(
        `INSERT INTO absent_sessions (session_id, event_at) ${select}
         ON CONFLICT(session_id) DO UPDATE SET event_at = MAX(event_at, excluded.event_at)`,
      )
      .bind(...values)

  // 前の内容の読み取りも、書き込みと同じバッチ（1 つのトランザクション）に入れる。
  // 別々に読むと、同時に届いた出来事どうしで、変わったかどうかを見誤る
  const writes: Statement[] = [
    db.prepare('SELECT state, agent, workspace, name, cwd, url, machine, event FROM sessions WHERE session_id = ?').bind(event.session_id),
  ]
  if (state === null) {
    writes.push(
      db.prepare('DELETE FROM sessions WHERE session_id = ?1 AND event_at <= ?2 RETURNING session_id').bind(event.session_id, at),
      absent('SELECT ?1, ?2 WHERE true', event.session_id, at),
    )
  } else if (event.event === 'resume') {
    // 再開は、確認待ちの行があるときだけ意味を持つ。送り直しが終了のあとに届いても、行を作り直さない
    writes.push(
      db
        .prepare(
          `UPDATE sessions SET state = ?3, since = CASE WHEN state = ?3 THEN since ELSE ?4 END, updated_at = ?4, event_at = ?2,
             unsent = NULL, event_id = ?5, event = ?6
           WHERE session_id = ?1 AND event_at <= ?2 AND event_id IS NOT ?5 RETURNING session_id`,
        )
        .bind(event.session_id, at, state, now, id, event.event),
      // 行がまだ無いとき（その前の出来事が届いていない）も、再開より前の確認待ちが後から届いたら反映しない
      absent('SELECT ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE session_id = ?1)', event.session_id, at),
    )
  } else {
    writes.push(
      db
        .prepare(
          // ワークスペースの名前は、急いで送る出来事（本人が止めたとき）には付いてこない。そのときは前の名前を残す
          `INSERT INTO sessions (session_id, machine, agent, workspace, name, cwd, url, state, since, updated_at, event_at, event_id, event)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, ?10, ?11, ?12
           WHERE NOT EXISTS (SELECT 1 FROM absent_sessions WHERE session_id = ?1 AND event_at >= ?10)
           ON CONFLICT(session_id) DO UPDATE SET
             machine = excluded.machine, agent = excluded.agent,
             workspace = COALESCE(excluded.workspace, sessions.workspace), name = excluded.name,
             cwd = excluded.cwd, url = excluded.url, updated_at = excluded.updated_at, event_at = excluded.event_at,
             unsent = NULL, event_id = excluded.event_id, event = excluded.event,
             since = CASE WHEN sessions.state = excluded.state THEN sessions.since ELSE excluded.since END,
             state = excluded.state
           WHERE excluded.event_at >= sessions.event_at AND sessions.event_id IS NOT excluded.event_id
           RETURNING session_id`,
        )
        .bind(event.session_id, event.machine, event.agent, event.workspace, event.name, event.cwd, event.url, state, now, at, id, event.event),
    )
  }

  // そのマシンでもう動いていないセッション（落ちて、終了の出来事を送れなかったもの）を消す。
  // 一覧はエージェントごとに届くので、一覧のあるエージェントの行だけを突き合わせる。
  // 消す行は、明示的に終わったセッションと同じく、時刻を残す
  const removals: number[] = []
  const remove = (where: string, ...values: unknown[]) => {
    writes.push(absent(`SELECT session_id, ?1 FROM sessions WHERE ${where}`, at, ...values))
    removals.push(writes.length)
    writes.push(db.prepare(`DELETE FROM sessions WHERE ${where} RETURNING session_id`).bind(at, ...values))
  }
  const lists = Object.entries(event.alive ?? {})
  for (const [agent, alive] of lists) {
    remove(
      'machine = ?2 AND agent = ?3 AND event_at < ?1 AND session_id NOT IN (SELECT value FROM json_each(?4))',
      event.machine,
      agent,
      JSON.stringify(alive),
    )
  }
  if (lists.length > 0) {
    const everyone = JSON.stringify(lists.flatMap(([, alive]) => alive))
    // エージェントを送らない古いフックが作った行。どの一覧にも無ければ消す
    remove('machine = ?2 AND agent IS NULL AND event_at < ?1 AND session_id NOT IN (SELECT value FROM json_each(?3))', event.machine, everyone)
    // 出来事は無いが生きているセッションが、古い行として消されないようにする
    writes.push(
      db
        .prepare(
          `UPDATE sessions SET updated_at = ?1 WHERE machine = ?2 AND updated_at < ?3
           AND session_id IN (SELECT value FROM json_each(?4))`,
        )
        .bind(now, event.machine, now - KEEP_ALIVE_EVERY_MS, everyone),
    )
  }

  const results = await db.batch(writes)
  type Shown = Pick<SessionRow, 'state' | 'agent' | 'workspace' | 'name' | 'cwd' | 'url' | 'machine'>
  const current = ((results[0]?.results ?? [])[0] as (Shown & { event: string | null }) | undefined) ?? null
  const applied = ids(results[1]).length > 0
  const ended = [...(state === null && applied ? [event.session_id] : []), ...removals.flatMap((i) => ids(results[i]))]
  const shown = (row: Shown) => JSON.stringify([row.state, row.agent, row.workspace, row.name, row.cwd, row.url, row.machine])
  // 種類を残していない行（この列ができる前のもの）は、通知が残っているものとして扱う
  const clearsNotice =
    applied && current !== null && (current.event === null || leavesNotice(current.event)) && !leavesNotice(event.event)
  const changed =
    ended.length > 0 ||
    clearsNotice ||
    (applied &&
      state !== null &&
      (current === null ||
        shown(current) !==
          shown({
            ...event,
            state,
            workspace: event.workspace ?? current.workspace,
            // 再開は状態だけを変える
            ...(event.event === 'resume' ? { ...current, state } : {}),
          })))
  return { id, state: applied ? state : null, applied, changed, clearsNotice, ended }
}

/** 1 台にも送れなかった通知。`sessions.unsent` に JSON で残す */
export interface Unsent {
  /** FCM の data */
  data: Record<string, string>
  /** これより前には送り直さない時刻（ミリ秒） */
  not_before: number
}

/** 1 台にも送れなかった通知を、見回りで送り直すために残す（null なら取り消す）。そのあとに別の出来事を反映していたら、用済みなので残さない */
export const keepUnsent = (db: Database, sessionId: string, eventId: string, unsent: Unsent | null): Promise<unknown> =>
  db.batch([
    db.prepare('UPDATE sessions SET unsent = ?1 WHERE session_id = ?2 AND event_id = ?3').bind(unsent && JSON.stringify(unsent), sessionId, eventId),
  ])

/** そのセッションに最後に反映した出来事か */
export async function isLatest(db: Database, sessionId: string, eventId: string): Promise<boolean> {
  const [found] = await db.batch([db.prepare('SELECT 1 FROM sessions WHERE session_id = ? AND event_id = ?').bind(sessionId, eventId)])
  return (found?.results ?? []).length > 0
}

/** 行の無いセッションの記録を残す長さ。出来事が遅れて届くのは、長くても送信の期限（数秒）のあいだ */
const ABSENT_FOR_MS = 24 * 3600 * 1000

/** 古くなった行を消す。出来事が届かなくなったセッションと、行の無いセッションの記録 */
export const sweep = (db: Database, now: number, staleAfterMs: number): Promise<unknown> =>
  db.batch([
    db.prepare('DELETE FROM sessions WHERE updated_at < ?').bind(now - staleAfterMs),
    db.prepare('DELETE FROM absent_sessions WHERE event_at < ?').bind(now - ABSENT_FOR_MS),
  ])
