import { generateKeyPairSync } from 'node:crypto'
import type { TestContext } from 'node:test'
import worker from '../src/index.ts'
import { memoryDatabase } from './database.ts'

const SECRET = 's3cret'
const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

/** FCM へ送った 1 通 */
export interface Sent {
  token: string
  data: Record<string, string>
  android: Record<string, unknown>
}
/** FCM の応答。例外を投げると、つながらなかったことになる */
export type Fcm = (message: Sent) => Response | Promise<Response>

export const ok: Fcm = () => Response.json({ name: 'm' })
export const failure = (status: number, errorCode?: string, headers: Record<string, string> = {}): Response =>
  Response.json({ error: { status: 'ERROR', details: errorCode ? [{ errorCode }] : [] } }, { status, headers })

/** メモリ上の D1 と、偽の FCM につないだ Worker */
export function start(t: TestContext, { devices = ['phone'] }: { devices?: string[] } = {}) {
  const db = memoryDatabase()
  for (const token of devices) db.query('INSERT INTO devices (id, fcm_token, name, registered_at) VALUES (?, ?, ?, 0)', token, token, token)
  const sent: Sent[] = []
  /** Worker が waitUntil に渡した処理 */
  const background: Promise<unknown>[] = []
  const backend = { db, sent, background, fcm: ok, request, get, post, cron, settle }

  t.mock.method(console, 'error', () => {})
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (String(url).startsWith('https://oauth2.googleapis.com/')) return Response.json({ access_token: 'a', expires_in: 3600 })
    const { message } = JSON.parse(String(init.body)) as { message: Sent }
    sent.push(message)
    return backend.fcm(message)
  })

  const env = {
    DB: db,
    SHARED_SECRET: SECRET,
    FCM_PROJECT_ID: 'p',
    FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'a@example.com', private_key: privateKey }),
  } as never
  const ctx = { waitUntil: (p: Promise<unknown>) => void background.push(p), passThroughOnException() {} } as never

  async function request(method: string, path: string, body?: unknown, authorization: string | null = `Bearer ${SECRET}`) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (authorization !== null) headers.Authorization = authorization
    const init = { method, headers, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) }
    const res = await worker.fetch(new Request(`https://backend.test${path}`, init) as never, env, ctx)
    return { status: res.status, body: (await res.json()) as Record<string, any> }
  }
  function get(path: string) {
    return request('GET', path)
  }
  function post(path: string, body: unknown) {
    return request('POST', path, body)
  }
  /** waitUntil に渡された処理を、その中で渡されたものも含めて終わらせる */
  async function finish() {
    while (background.length > 0) await Promise.all(background.splice(0))
  }
  async function cron() {
    worker.scheduled(null as never, env, ctx)
    await finish()
  }
  /** 応答のあとも続く処理を、間を空ける待ちを飛ばして終わらせる（t.mock.timers で setTimeout を置き換えておく） */
  async function settle() {
    let done = false
    void finish().finally(() => (done = true))
    while (!done) {
      t.mock.timers.tick(1000)
      await new Promise(setImmediate)
    }
  }
  return backend
}
