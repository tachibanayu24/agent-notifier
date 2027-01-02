/** 端末に出す通知。FCM の data メッセージ（`type: notify`）の中身になる */
export interface Notification {
  /**
   * `done` は済んだもの、`wait` は対応が要るものと LLM からの知らせ、`help` は LLM が本人を呼んだもの。
   * 端末は種類ごとに目立たせ方を変え、`done` が届くと同じまとまりの `wait` を消す（`help` は消さない）
   */
  kind: 'done' | 'wait' | 'help'
  title: string
  body: string
  /** タップで開く URL。空ならアプリを開く */
  url: string
  /** セッションの通知ではマシンとエージェントも合わせて識別する。それ以外では通知をまとめる単位 */
  session_id: string
  machine?: string
  /** 通知のもとになったセッションのエージェント。セッションの通知でないとき、分からないときは項目ごと省く */
  agent?: string
  /** もとになった出来事が起きた時刻（ミリ秒の数字）。端末は、同じまとまりの、これより前の通知を後から出さない。順序の無いものは省く */
  at?: string
  seq?: string
  event_id?: string
}

/** 各項目は空でないので、先頭の : で区切り文字を含む組だけを区別できる。通常のキーは通知済みの記録と同じにする */
export function notificationKey(...parts: string[]): string {
  return parts.some((part) => part.includes(':')) ? ':' + JSON.stringify(parts) : parts.join(':')
}

const UNITS: [number, string][] = [
  [24 * 3600_000, '日'],
  [3600_000, '時間'],
  [60_000, '分'],
]

/** 時間の長さを、大きい単位 2 つまでで書く。1 分に満たなければ 1 分 */
export function span(ms: number): string {
  const parts: string[] = []
  let rest = Math.max(ms, 60_000)
  for (const [size, unit] of UNITS) {
    const n = Math.floor(rest / size)
    rest -= n * size
    if (n > 0 && parts.length < 2) parts.push(`${n} ${unit}`)
    else if (parts.length > 0) break
  }
  return parts.join(' ')
}
