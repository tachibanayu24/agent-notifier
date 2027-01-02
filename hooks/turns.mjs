// セッションの本体の手番が、いつ始まって、いつ止まったかを書き残す。
//
// 並んで動くフックが互いの記録を上書きしないように、出来事 1 つを `<時刻>-<プロセス>.<出来事>` の空のファイルで置き、
// いちばん新しいものだけを残す。

import { closeSync, openSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { privateDir } from './lib.mjs'

/** 終わりの記録は、遅れて動いたフックが見るので残す。出来事の無いまま、この長さ（ミリ秒）がたったら消す */
const KEEP_MS = 7 * 24 * 3600_000

const timeOf = (name) => Number(name.split('-')[0])

function namesIn(dir) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/** 記録を古い順に返す。無ければ空 */
const entries = (dir) => namesIn(dir).sort((a, b) => timeOf(a) - timeOf(b))

/** `at` に始まったフックの出来事を書き残す。書けなくても、出来事は送れるように、失敗を無視する */
export function recordTurn(dir, event, at, roots) {
  try {
    privateDir(dir)
    closeSync(openSync(join(dir, `${at}-${process.pid}.${event}`), 'w', 0o600))
    for (const name of entries(dir).slice(0, -1)) rmSync(join(dir, name), { force: true })
    // セッション終了のフックがないエージェントでも開始時に古い記録を消す
    if (event === 'start' || event === 'end') {
      for (const root of roots ?? [dirname(dir)]) forgetOld(root)
    }
  } catch {
    // 順序を比べられないだけ
  }
}

/**
 * 最後の本体の出来事（`event`）と、そのフックが始まった時刻（`at`）。無ければ `at` は 0。
 * 出来事を書き残し、lib.mjs の stamp で時刻を取ってから読めば、そこに無い出来事のフックが取る時刻は、必ずそれより後になる
 */
export function lastTurn(dir) {
  const name = entries(dir).at(-1)
  return name ? { event: name.split('.')[1], at: timeOf(name) } : { event: null, at: 0 }
}

/** 長いあいだ出来事の無いセッションの記録を消す（終わったか、終わりを送れずに落ちた） */
function forgetOld(root) {
  for (const name of namesIn(root)) {
    try {
      if (Date.now() - statSync(join(root, name)).mtimeMs > KEEP_MS) rmSync(join(root, name), { recursive: true, force: true })
    } catch {
      // ほかのフックが消した
    }
  }
}
