import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

/** D1 と同じ形で使える、メモリ上の SQLite。マイグレーションを順に当てる */
export function memoryDatabase() {
  const sqlite = new DatabaseSync(':memory:')
  const dir = new URL('../migrations/', import.meta.url)
  for (const file of readdirSync(dir).sort()) sqlite.exec(readFileSync(new URL(file, dir), 'utf8'))
  const statement = (sql: string, values: unknown[] = []) => {
    const all = () => ({ results: sqlite.prepare(sql).all(...(values as never[])).map((row) => ({ ...row })) })
    return {
      bind: (...next: unknown[]) => statement(sql, next),
      all: async () => all(),
      first: async () => all().results[0] ?? null,
      run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...(values as never[])).changes) } }),
      /** batch の中で使う。D1 のバッチは 1 つのトランザクションなので、途中でほかの処理に譲らない */
      sync: all,
    }
  }
  return {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: unknown[]) => statements.map((s) => (s as ReturnType<typeof statement>).sync()),
    /** テストから行を直接読み書きする */
    query: (sql: string, ...values: unknown[]) => statement(sql, values).sync().results as Record<string, any>[],
  }
}
