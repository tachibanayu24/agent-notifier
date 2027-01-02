// どのエージェントにも共通の部品。エージェントごとに違うところは agents/ に置く。

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, existsSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { basename, dirname, join } from 'node:path'

const TAIL_BYTES = 4_000_000

/** ほかのコマンドを待ってよい時刻（ミリ秒） */
let deadline = Infinity

/** 送る前の調べものを、この時刻までに終わらせる。過ぎたら、分からなかったものとして先へ進む */
export function setDeadline(at) {
  deadline = at
}

/** コマンドを待つ長さ。`limit` と、期限までの残りの短いほう（0 は無制限になるので、1 より短くしない） */
export const within = (limit) => Math.max(1, Math.min(limit, deadline - Date.now()))

/** この入力を起こしたサブエージェントの ID。セッションの本体なら空文字。サブエージェントのフックも、親と同じ session_id で届く */
export const actorOf = (input) => (typeof input?.agent_id === 'string' ? input.agent_id : '')

/**
 * どのエージェントでも同じ名前で届くフックが表す出来事の名前。送らないものは null。
 * `waiting` は確認待ちの目印（`{actor, tool}` の配列）で、確認待ちでなければ null。
 */
export function commonEventFor(input, waiting) {
  switch (input?.hook_event_name) {
    case 'SessionStart':
      // 圧縮のあとの再開は手番の途中なので、新しいセッションとして扱わない
      return input.source === 'compact' ? null : 'start'
    case 'UserPromptSubmit':
      return 'prompt'
    case 'PostToolUse':
      return answered(waiting, input).length > 0 ? 'resume' : null
    case 'Stop':
    case 'Interrupt':
      // 止められた手番では、Stop は届かない
      return 'stop'
    case 'SessionEnd':
      return 'end'
    default:
      return null
  }
}

/**
 * 本人が止めた手番か。本人は画面を見ているので、完了を通知しない。
 * 止めたのが本人以外（別のセッション、エージェント自身）のときは、ふつうの手番の終わりとして扱う。
 */
export const stoppedByUser = (input) => input?.hook_event_name === 'Interrupt' && (input.source ?? 'user') === 'user'

/** 手番の始まり（ミリ秒）から数えた秒数。60 秒に届いていない手番を、60 秒と数えないように切り捨てる。分からなければ null */
export const secondsSince = (started, now) => (started === null ? null : Math.max(0, Math.floor((now - started) / 1000)))

/** 長さを `limit` 文字までにする。絵文字の途中で切らない */
export const clip = (text, limit) => text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')

/**
 * 送り先の URL。共有シークレットを平文で流さないように、https か、このマシン自身（http）だけを通す。使えなければ null
 */
export function backendUrl(config) {
  const url = (config?.AGENT_NOTIFIER_BACKEND_URL ?? '').replace(/\/+$/, '')
  // URL が余分なスラッシュや 127.1 のようなホスト名を補正する前に判定する
  const local = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(url)
  if (!local && !/^https:\/\/[^/]/.test(url)) return null
  if (/[\s\\?#]/.test(url)) return null
  try {
    const parsed = new URL(url)
    return parsed.hostname && !parsed.username && !parsed.password ? url : null
  } catch {
    return null
  }
}

/**
 * ツールの入力の、項目ごとのハッシュ。確認待ちの目印に書いて、動いたツールの入力と比べる。
 * 入力には、トークンなどを含むコマンドが入っていることがあるので、そのままでは書かない
 */
export const fingerprint = (toolInput) =>
  Object.fromEntries(
    Object.entries(toolInput ?? {}).map(([key, value]) => [key, createHash('sha256').update(JSON.stringify(value) ?? '').digest('hex').slice(0, 16)]),
  )

/**
 * この確認待ちは、この入力のツールが動いたことで答えが出たか。
 * 待っていたツールが動いたら、本人が答えたということ。
 * 並列のツールや、ほかのサブエージェントのツールが終わっただけのときは、まだ待っている。
 * 目印に入っているのは分かったことだけで、誰が待っているか分からなければ `actor` が null、
 * どのツールか分からなければ `tool` が空文字。分からないものは比べない。
 * ツールの入力（`input`）は、目印にある項目だけを比べる（質問のツールの入力には、答えが足されて届く）
 */
function answers(input, w) {
  if (w.untilPrompt || (w.actor !== null && w.actor !== actorOf(input))) return false
  if (w.id && input?.tool_use_id) return w.id === input.tool_use_id
  if (w.tool !== '' && w.tool !== input?.tool_name) return false
  const ran = fingerprint(input?.tool_input)
  return Object.entries(w.input ?? {}).every(([key, hash]) => ran[key] === hash)
}

/**
 * 確認待ちのうち、この入力のツールが動いたことで答えが出たもの。無ければ空。
 * 1 つのツールで答えが出るのは 1 件だけで、ID や入力まで一致するものを、名前だけで見るものより先に選ぶ。ほかに、答えは出たのに再開や残った待ちを送れなかったもの（`resend`）を、すべて返す
 */
export function answered(waiting, input) {
  const all = waiting ?? []
  const hits = all.filter((w) => !w.resend && answers(input, w))
  const hit = hits.find((w) => w.id || w.input) ?? hits[0]
  return [...(hit ? [hit] : []), ...all.filter((w) => w.resend)]
}

/** ほかのフックと競合したときに、やり直す回数の上限（消せない、書き直せないファイルがあっても終わるように） */
export const RETRIES = 20

/** まだ知らせていない待ちは、ファイルの名前で表す（知らせたことを、名前を変えるだけで、ほかのフックと競合せずに書けるように） */
const QUIET = '.quiet.json'
const isQuiet = (file) => file.endsWith(QUIET)

/**
 * 確認待ちの目印を読む。セッションごとのディレクトリに、待ち 1 件を 1 ファイルで置く
 * （並んで動くフックが、互いの待ちを上書きしないように、作ると消すだけで表す）。無ければ null。
 * 返す要素の `file` は、その待ちのファイル名、`at` は、その待ちができた時刻（ミリ秒）、`quiet` は、許可を求めただけで、
 * 本人にはまだ知らせていないか。古い順に並ぶ。
 */
export function readWaiting(dir, retries = RETRIES) {
  let names
  try {
    names = readdirSync(dir)
  } catch (e) {
    // 前のバージョンのフックは、1 つのファイルに書いていた。何を待っているか分からない確認待ちとして扱う
    return e.code === 'ENOTDIR' ? [{ actor: null, tool: '', message: null, file: null, at: 0 }] : null
  }
  const waiting = []
  for (const file of names.filter((name) => name.endsWith('.json')).sort()) {
    const at = Number(file.split('-')[0])
    let text
    try {
      text = readFileSync(join(dir, file), 'utf8')
    } catch {
      // ほかのフックが消したか、知らせたものにして名前を変えた。変えた名前は、読んだ一覧に無い
      if (retries > 0) return readWaiting(dir, retries - 1)
      continue
    }
    try {
      const entry = JSON.parse(text)
      const { actor, tool, message } = entry
      waiting.push({
        ...entry,
        actor: typeof actor === 'string' ? actor : null,
        tool: typeof tool === 'string' ? tool : '',
        message: typeof message === 'string' ? message : null,
        file,
        at,
        quiet: isQuiet(file),
      })
    } catch {
      waiting.push({ actor: null, tool: '', message: null, file, at, quiet: isQuiet(file) })
    }
  }
  return waiting.length > 0 ? waiting : null
}

/** 権限を変える。ほかのフックが先に消していても、変えられなくても、出来事は送る */
function restrict(path, mode) {
  try {
    chmodSync(path, mode)
  } catch {
    // 権限が変わらないだけ
  }
}

/** 前のバージョンが、ほかの利用者にも読める権限で作ったディレクトリなら、中のファイルと、1 つ上のディレクトリも合わせて直す */
function restrictDir(dir) {
  try {
    if ((statSync(dir).mode & 0o077) !== 0) {
      restrict(dir, 0o700)
      for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isFile()) restrict(join(dir, entry.name), 0o600)
    }
    if ((statSync(dirname(dir)).mode & 0o077) !== 0) restrict(dirname(dir), 0o700)
  } catch {
    // ほかのフックが消した
  }
}

/**
 * 手元に残すファイルを置くディレクトリを、本人だけが読めるように作る。
 * 1 つ上のディレクトリの権限も直すので、`~/.cache/agent-notifier` より下のディレクトリだけに使う
 */
export function privateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  restrictDir(dir)
}

/**
 * 確認待ちを 1 件足す。同じところが同じツールで 2 件待つこともあるので、件ごとに別のファイルにする。
 * `message` は通知の本文。ほかの待ちに先に答えが出たときに、残った待ちの本文で通知を出し直すのに使う。
 * ほかの項目は、分かるものだけを書く。
 *   input        ツールの入力（fingerprint）
 *   id           ツールの実行の ID（tool_use_id）
 *   resend       答えは出ているが、再開や残った待ちを送れなかった。次に動いたのがどのツールでも送り直す
 *   untilPrompt  ツールが終わっても手番が終わっても答えが出ておらず、本人の次の入力まで待ちが続く
 * `quiet` なら、まだ知らせていない待ちとして書く。`since` は、最初に書いた時刻（知らせると、ファイルの名前の時刻は変わる）。
 * エージェントの定義が足した項目も、そのまま残る
 */
export function addWaiting(dir, { quiet = false, ...entry }) {
  for (let i = 0; ; i++) {
    try {
      privateDir(dir)
    } catch {
      // 前のバージョンのフックが書いたファイルが残っている
      rmSync(dir, { force: true })
      privateDir(dir)
    }
    const since = Date.now()
    const path = join(dir, `${since}-${process.pid}${quiet ? QUIET : '.json'}`)
    try {
      replaceFile(path, JSON.stringify({ message: null, ...entry, since }))
      return path
    } catch (e) {
      // 作ったディレクトリを、最後の待ちを外したほかのフックが、書く前に消した（macOS では EINVAL になることもある）
      if (i >= RETRIES) throw e
    }
  }
}

/** ファイルを、本人だけが読めるように書き換える。同時に動くほかのフックに、書きかけを読ませない */
export function replaceFile(path, text) {
  const draft = `${path}.${process.pid}.tmp`
  writeFileSync(draft, text, { mode: 0o600 })
  renameSync(draft, path)
}

// 同じマシンのフックどうしで比べられる単調時計。長く稼働するマシンでも整数の精度を保つため、100 ナノ秒単位にする
export const sequence = () => Number(process.hrtime.bigint() / 100n)

/**
 * 目印を変えたあとに、その出来事の時刻を取る。返したあとに読んだ目印には、この時刻までにほかのフックが変えたものが、
 * すべて入っている（同じミリ秒のうちに変えたものを見落とさないように、次のミリ秒まで待つ）
 */
export function stamp() {
  const at = Date.now()
  const seq = sequence()
  while (Date.now() === at);
  return { at, seq }
}

/** 足したばかりの確認待ち（addWaiting が返したファイル）を取り消す。 */
export function dropWaiting(dir, path) {
  rmSync(path, { force: true })
  removeIfEmpty(dir)
}

export function removeIfEmpty(dir) {
  try {
    rmdirSync(dir)
  } catch {
    // ほかの待ちが残っている（前のバージョンの目印なら、もう無い）
  }
}

/** 目印のファイルを消す。ほかのフックが先に消していたら false */
function claim(dir, { file }) {
  try {
    // 前のバージョンのフックが書いた目印は、ファイルが 1 つだけ
    unlinkSync(file === null ? dir : join(dir, file))
    return true
  } catch {
    return false
  }
}

/**
 * この入力で答えが出た確認待ちを外して、外したものを返す。外せるものが無ければ空。
 * 並んで動くフックが同じ待ちを選んだときは、消せたほうだけがその待ちを取り、もう一方は読み直して次の候補を取る
 * （同じところが同じツールで 2 件待っていて、2 件の答えが同時に出たときや、知らせたことを書いている途中に
 * 答えが出たときに、1 件が残らないように）。
 * `find` は、待ちの一覧と入力から、答えが出たものを選ぶ
 */
export function takeWaiting(dir, waiting, input, find = answered) {
  const taken = []
  let list = waiting
  for (let i = 0; i < RETRIES; i++) {
    const found = find(list, input)
    const claimed = found.filter((w) => claim(dir, w))
    taken.push(...claimed)
    // 送れなかった再開の目印（`resend`）は、ほかのフックが取ったのなら、やり直さなくてよい
    if (found.every((w) => w.resend || claimed.includes(w))) break
    list = readWaiting(dir)
  }
  removeIfEmpty(dir)
  return taken
}

/** 待ちを、いま知らせたものにして、そのファイルを返す。答えが先に出ていたら null */
export function announceWaiting(dir, { file }) {
  const path = join(dir, `${Date.now()}-${process.pid}.json`)
  try {
    renameSync(join(dir, file), path)
    restrictDir(dir)
    return path
  } catch {
    return null
  }
}

export function clearWaiting(dir) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // 消しているあいだに、ほかのフックが待ちを書いた。片付けられなくても、出来事は送る
  }
}

/**
 * 確認待ちを、`keeps` が true を返すものだけを残して片付ける。残したものを古い順に返す。
 * 一覧（`waiting`）を読んだあとに、ほかのフックが書いた待ちは消さず、答えが出て外された待ちは返さない
 */
export function clearWaitingExcept(dir, waiting, keeps) {
  const kept = []
  for (const w of waiting ?? []) {
    if (w.file === null || !keeps(w)) claim(dir, w)
    else if (existsSync(join(dir, w.file))) kept.push(w)
  }
  removeIfEmpty(dir)
  return kept
}

/** 会話記録の末尾。読めなければ null。 */
export function readTail(path) {
  try {
    const fd = openSync(path, 'r')
    try {
      const size = fstatSync(fd).size
      const length = Math.min(size, TAIL_BYTES)
      const buffer = Buffer.alloc(length)
      readSync(fd, buffer, 0, length, size - length)
      return buffer.toString('utf8')
    } finally {
      closeSync(fd)
    }
  } catch {
    return null
  }
}

/** 会話記録（1 行に 1 つの JSON）の末尾を、新しいほうから順に返す。`marker` があれば、それを含む行だけを読む。読めない行は除く */
export function* entriesFromEnd(path, marker = '') {
  const lines = readTail(path)?.split('\n') ?? []
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i] || !lines[i].includes(marker)) continue
    let entry
    try {
      entry = JSON.parse(lines[i])
    } catch {
      continue // 末尾だけを読むので、最初の行は途中から始まっていることがある
    }
    if (entry && typeof entry === 'object') yield entry
  }
}

// ---- 動いているセッションの一覧 ----
//
// セッションごとに `{sessionId, pid, procStart}` の JSON を 1 つ置いたディレクトリを読む。
// Claude Code は自分で書く。一覧を残さないエージェントでは、フックが remember と forget で書く。

/** セッションのファイル。`complete` は、どのファイルも読めたかどうか。 */
export function readSessions(sessionsDir) {
  let files
  try {
    files = readdirSync(sessionsDir).filter((f) => f.endsWith('.json'))
  } catch {
    return { sessions: [], complete: false }
  }
  const sessions = []
  let complete = true
  for (const file of files) {
    try {
      const session = JSON.parse(readFileSync(join(sessionsDir, file), 'utf8'))
      // 中身が足りないファイルは、書き換えの途中かもしれない。どのセッションが生きているかを決めない
      if (typeof session?.sessionId === 'string') sessions.push(session)
      else complete = false
    } catch {
      complete = false
    }
  }
  return { sessions, complete }
}

/** 同じ番号を別のプロセスが使い回していないかを見るときの、開始時刻のずれの許容（ミリ秒） */
const START_TOLERANCE_MS = 5000

/**
 * このマシンで生きているセッションの ID。分からなければ null。
 * 読めないファイルがあるときは、書き換えの途中を読んだだけかもしれないので、分からないとする。
 * `processStarts` は、番号の一覧から、生きているプロセスの番号と開始時刻（分からなければ null）の Map を返す。
 */
export function aliveSessionIds(sessionsDir, processStarts = runningProcessStarts) {
  const { sessions, complete } = readSessions(sessionsDir)
  if (!complete) return null
  const starts = processStarts(sessions.map((s) => s.pid).filter(Number.isInteger))
  return sessions
    .filter((s) => {
      if (typeof s.sessionId !== 'string' || !starts.has(s.pid)) return false
      const recorded = Date.parse(`${s.procStart} UTC`)
      const actual = starts.get(s.pid)
      return Number.isNaN(recorded) || actual === null || Math.abs(recorded - actual) <= START_TOLERANCE_MS
    })
    .map((s) => s.sessionId)
}

// マシン名は / や .. を含み得る。大文字と小文字を区別しないファイルシステムでも区別する
const machineKey = (machine) => createHash('sha256').update(machine).digest('hex')

export const machineCache = ({ home, machine }) => join(home, '.cache/agent-notifier/machines', machineKey(machine))

// 確認待ちが無ければ設定を読まずに済むように、マシン名だけを最後の階層にする。
// 旧形式のセッション ID には . が入らないので、旧形式の目印とは重ならない
export const waitingRoot = (home, agent, id) => join(home, '.cache/agent-notifier/waiting', `${agent}.${id}`)
export const waitingDir = ({ home, machine }, agent, id) => join(waitingRoot(home, agent, id), machineKey(machine))

// 旧形式には送信元がない。並行するフックが同じ記録を二重に引き継がないように移動する
export function inheritCache(previous, path) {
  if (!existsSync(path) && existsSync(previous)) {
    try {
      privateDir(dirname(path))
      renameSync(previous, path)
    } catch {
      // ほかのフックが先に移動したか、書き込めない。新しい記録は通常どおり扱う
    }
  }
  return path
}

export const machineDir = (where, ...parts) => inheritCache(
  join(where.home, '.cache/agent-notifier', ...parts),
  join(machineCache(where), ...parts),
)

/** 一覧を残さないエージェントのセッションを、フックが書き残す場所。 */
export const trackedDir = (where, agentId) => machineDir(where, 'sessions', agentId)

/**
 * 動いているセッションとして書き残す。`found` は、エージェントのプロセス（`{pid, procStart}`）。
 * プロセスが分からなかったときも、分からないセッションがあることを書き残す。
 */
export function remember(dir, sessionId, found) {
  privateDir(dir)
  replaceFile(join(dir, `${sessionId}.json`), JSON.stringify({ sessionId, pid: found?.pid ?? null, procStart: found?.procStart ?? null }))
}

/** 書き残したセッションに、出来事が届いたことだけを残す。書き残していなければ false */
export function touch(dir, sessionId) {
  try {
    const now = new Date()
    utimesSync(join(dir, `${sessionId}.json`), now, now)
    return true
  } catch {
    return false
  }
}

export function forget(dir, sessionId) {
  rmSync(join(dir, `${sessionId}.json`), { force: true })
}

/** プロセスの分からないセッションを、出来事が届かなくなってから、動いているものとして扱う長さ */
const SESSION_TTL_MS = 7 * 24 * 3600_000

export const expired = (mtime, now) => now - mtime > SESSION_TTL_MS

/**
 * フックが書き残したセッションのうち、生きているものの ID。分からなければ null。落ちたセッションのファイルは捨てる。
 * プロセスの分からないセッション（プロセスを見つけられなかった、常駐のプロセスに任されている）は、
 * 落ちたかどうかを確かめられないので、終わりの出来事が届くまで生きているものとして扱う。
 * 終わりの出来事を送れずに落ちたものが残り続けないように、出来事が長く届かなければ捨てる。
 */
export function aliveTrackedSessionIds(dir, processStarts, now = Date.now()) {
  let names
  try {
    names = readdirSync(dir).filter((f) => f.endsWith('.json'))
  } catch (e) {
    // まだ 1 つも書いていなければ、動いているセッションは無い。読めないだけのときは、分からないとする
    return e.code === 'ENOENT' ? [] : null
  }
  if (names.length === 0) return []
  // 読む前のファイル。調べているあいだに書き直されたものを見分ける
  const before = new Map(names.map((name) => [name, revisionOf(join(dir, name))]))
  const { sessions, complete } = readSessions(dir)
  if (!complete) return null
  const unknown = []
  for (const session of sessions) {
    if (session.pid !== null) continue
    try {
      // 書き残したファイルは、出来事のたびに書き直す
      if (!expired(statSync(join(dir, `${session.sessionId}.json`)).mtimeMs, now)) unknown.push(session.sessionId)
    } catch {
      // ほかのフックが消した
    }
  }
  const running = aliveSessionIds(dir, processStarts)
  if (!running) return null
  const alive = [...running, ...unknown]
  for (const name of names) {
    const id = basename(name, '.json')
    if (!alive.includes(id) && !discard(join(dir, name), before.get(name))) alive.push(id)
  }
  return alive
}

/** ファイルが書き直されると変わる値。書き直すと別のファイルに置き換わるので、更新時刻が同じでも番号で分かる。無ければ null */
function revisionOf(path) {
  try {
    const { ino, mtimeMs } = statSync(path)
    return `${ino}:${mtimeMs}`
  } catch {
    return null
  }
}

/**
 * 落ちたセッションのファイルを捨てる。`revision` のあとに、ほかのフックが書き直していたら、残して false を返す。
 * 確かめてから消すまでのあいだに書き直されないように、名前を変えてから確かめる
 */
function discard(path, revision) {
  const aside = `${path}.${process.pid}.old`
  try {
    renameSync(path, aside)
  } catch {
    return true // ほかのフックが捨てた
  }
  const rewritten = revisionOf(aside) !== revision
  try {
    if (rewritten) linkSync(aside, path)
  } catch {
    // そのあいだに、また書かれた。新しいほうを残す
  }
  rmSync(aside, { force: true })
  return !rewritten
}

// ---- プロセス ----

/** `ps` に 1 回だけ聞いて、生きているプロセスの番号と開始時刻を返す。 */
function runningProcessStarts(pids) {
  const starts = new Map()
  if (pids.length === 0) return starts
  try {
    const out = execFileSync('/bin/ps', ['-o', 'pid=,lstart=', '-p', pids.join(',')], {
      encoding: 'utf8',
      timeout: within(2000),
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { TZ: 'UTC', LC_ALL: 'C' },
    })
    for (const line of out.split('\n')) {
      const found = /^\s*(\d+)\s+(.+?)\s*$/.exec(line)
      if (!found) continue
      const at = Date.parse(`${found[2]} UTC`)
      starts.set(Number(found[1]), Number.isNaN(at) ? null : at)
    }
  } catch (e) {
    // どれも生きていないと ps は失敗で終わる。それ以外で聞けなかったときは、番号があるかだけを見る
    if (e.status === 1) return starts
    for (const pid of pids) if (pidExists(pid)) starts.set(pid, null)
  }
  return starts
}

function pidExists(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}

function processInfo(pid) {
  const out = execFileSync('/bin/ps', ['-o', 'ppid=,lstart=,comm=', '-p', String(pid)], {
    encoding: 'utf8',
    timeout: within(2000),
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { TZ: 'UTC', LC_ALL: 'C' },
  })
  const found = /^\s*(\d+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s+(.+?)\s*$/.exec(out)
  return found ? { ppid: Number(found[1]), procStart: found[2], command: basename(found[3]) } : null
}

/** プロセスの引数を含むコマンドライン。聞けなければ空文字 */
export function processArgs(pid, run = execFileSync) {
  try {
    return run('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8', timeout: within(2000), stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return ''
  }
}

/**
 * 親をたどって最初に見つかる、`commands` のどれかの名前のプロセス。見つからなければ null。
 * `ask` は、番号から `{ppid, procStart, command}` を返す。
 */
export function findAncestor(commands, { pid = process.ppid, ask = processInfo, depth = 6 } = {}) {
  try {
    for (let i = 0; i < depth && pid > 1; i++) {
      const found = ask(pid)
      if (!found) return null
      if (commands.includes(found.command)) return { command: found.command, pid, procStart: found.procStart }
      pid = found.ppid
    }
  } catch {
    // 聞けなければ、分からないとする
  }
  return null
}

// ---- 送る内容 ----

/** このセッションがいる cmux のワークスペースの名前。cmux の外や、聞けなかったときは null。 */
export function workspaceTitle(env, run = execFileSync) {
  const id = env.CMUX_WORKSPACE_ID
  if (!id) return null
  try {
    const out = run(env.CMUX_BUNDLED_CLI_PATH || 'cmux', ['workspace', 'list', '--json'], {
      encoding: 'utf8',
      timeout: within(3000),
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...env, CMUX_QUIET: '1' },
    })
    return JSON.parse(out).workspaces.find((w) => w.id === id)?.title || null
  } catch {
    return null
  }
}

/** `KEY=値` の行を読む。読めなければ null。 */
export function loadConfig(path) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return null
  }
  const config = {}
  for (const line of text.split('\n')) {
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/)
    if (m) config[m[1]] = m[2].trim().replace(/^(["'])(.*)\1$/, '$2')
  }
  return config
}

// バックエンドが拒否する識別子は、別のマシンやセッションと取り違えないように切り詰めない
export function machineName(config) {
  const name = config.AGENT_NOTIFIER_MACHINE || hostname().split('.')[0]
  return name && name.length <= 80 ? name : null
}

export const validSessionId = (id) => typeof id === 'string' && /^[\w-]{1,200}$/.test(id)

/** そのマシンを表す色（`#rrggbb`）。一覧で、マシンの名前のラベルに使う。設定に無い、形が違うときは null */
export const machineColor = (config) => (/^#[0-9a-f]{6}$/i.test(config.AGENT_NOTIFIER_MACHINE_COLOR ?? '') ? config.AGENT_NOTIFIER_MACHINE_COLOR : null)

/** 通知の本文にする文字列の長さの上限。バックエンドでも切るが、長い発言をそのまま送らない */
export const MESSAGE_LIMIT = 1000

export const clipMessage = (message) => (typeof message === 'string' && clip(message.trimStart(), MESSAGE_LIMIT)) || null

/**
 * 本人を呼ぶとき、本人に知らせるときにバックエンドへ送る内容。
 * `agent` は呼んだエージェント（agents/index.mjs の callingAgent）。エージェントの外から呼んだときは null。
 */
export function buildCall(message, { agent, env, config, cwd, workspace }) {
  const machine = machineName(config)
  if (!machine) return null
  return {
    machine,
    agent: agent?.id ?? null,
    cwd,
    workspace,
    session_id: (agent && env[agent.sessionEnv]) || null,
    url: agent?.url(env, null) ?? null,
    message: clipMessage(message),
  }
}

/**
 * バックエンドへ送る内容。
 * `id` は出来事ごとの ID（送り直しをバックエンドが見分けるのに使う）、`at` は出来事が起きた時刻（ミリ秒）、`name` はセッションの名前、`message` は通知の本文、
 * `seconds` は手番にかかった秒数で、手番の終わりにだけ使う。
 * `alive` は、エージェントごとの、生きているセッションの ID。
 */
export function buildEvent(event, input, { agent, id, at, seq, env, config, name, url, workspace, alive, aliveAt, message, seconds }) {
  return {
    id,
    machine: machineName(config),
    machine_color: machineColor(config),
    agent: agent.id,
    session_id: input.session_id,
    event,
    at,
    ...(seq === undefined ? {} : { seq, alive_at: aliveAt }),
    cwd: input.cwd || env.PWD || '/',
    workspace,
    name: name || null,
    url: url ?? agent.url(env, input),
    message: clipMessage(message),
    turn_seconds: event === 'stop' ? seconds : null,
    alive,
  }
}
