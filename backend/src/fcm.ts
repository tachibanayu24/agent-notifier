import type { Message } from './messages.ts'

interface ServiceAccount {
  client_email: string
  private_key: string
}

let cachedToken: { token: string; expiresAt: number } | null = null
let inflightToken: Promise<string> | null = null

export async function getAccessToken(env: { FCM_SERVICE_ACCOUNT_JSON: string }): Promise<string> {
  const now = Date.now()
  if (cachedToken && cachedToken.expiresAt > now + 60_000) {
    return cachedToken.token
  }
  // 複数の端末へ同時に送るとき、キャッシュが空でも、トークンの交換は 1 回にまとめる。
  if (inflightToken) return inflightToken
  inflightToken = exchangeToken(env).finally(() => { inflightToken = null })
  return inflightToken
}

async function exchangeToken(env: { FCM_SERVICE_ACCOUNT_JSON: string }): Promise<string> {
  const sa = JSON.parse(env.FCM_SERVICE_ACCOUNT_JSON) as ServiceAccount
  const nowSec = Math.floor(Date.now() / 1000)
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const payload = b64url(
    JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: nowSec,
      exp: nowSec + 3600,
    })
  )
  const signingInput = `${header}.${payload}`
  const signature = await signRS256(signingInput, sa.private_key)
  const jwt = `${signingInput}.${signature}`

  const res = await request('OAuth token exchange', 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  })
  if (!res.ok) {
    // 応答の本文は、送った内容を含むことがあるのでログに出さない
    throw failed(`OAuth token exchange failed: ${res.status}`, res)
  }
  const data = await (res.json() as Promise<{ access_token: string; expires_in: number }>).catch(() => {
    throw new FcmRetryableError('OAuth token exchange failed: unreadable response', RETRY_AFTER_MS)
  })
  cachedToken = {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in - 60) * 1000,
  }
  return data.access_token
}

async function signRS256(data: string, privateKeyPem: string): Promise<string> {
  const pemBody = privateKeyPem
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\s+/g, '')
  const binaryDer = base64ToBytes(pemBody)
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    binaryDer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const sig = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    new TextEncoder().encode(data)
  )
  return bytesToB64url(new Uint8Array(sig))
}

function b64url(s: string): string {
  return bytesToB64url(new TextEncoder().encode(s))
}

function bytesToB64url(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64ToBytes(s: string): Uint8Array {
  const bin = atob(s)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

/** 失敗してから送り直すまでに空ける長さ（ミリ秒）。FCM は、10 秒以上、429 では Retry-After が無ければ 60 秒以上空けるように求めている */
const RETRY_AFTER_MS = 10_000
const RETRY_AFTER_LIMITED_MS = 60_000
/** 応答を待つ長さ（ミリ秒）。FCM は 10 秒以上にするように求めている */
const TIMEOUT_MS = 10_000

/** 時間を空ければ送れるかもしれない失敗（429、5xx、つながらない） */
export class FcmRetryableError extends Error {
  /** 送り直すまでに空ける長さ（ミリ秒） */
  readonly afterMs: number

  constructor(message: string, afterMs: number) {
    super(message)
    this.afterMs = afterMs
  }
}

/** 送り直すまでに空ける長さ。`header` は Retry-After（秒数か日時） */
export function retryAfterMs(status: number, header: string | null, now: number): number {
  const asked = header === null || header.trim() === '' ? NaN : /^\d+$/.test(header.trim()) ? Number(header) * 1000 : Date.parse(header) - now
  if (Number.isNaN(asked)) return status === 429 ? RETRY_AFTER_LIMITED_MS : RETRY_AFTER_MS
  return Math.max(asked, RETRY_AFTER_MS)
}

/** FCM が、トークンはもう使えないと答えたときに投げる。呼び出し側は、そのトークンを端末の一覧から消す。 */
export class FcmInvalidTokenError extends Error {
  readonly token: string

  constructor(token: string, status: number, detail: string) {
    super(`FCM token rejected (${status}): ${detail}`)
    this.token = token
  }
}

interface FcmErrorBody {
  error?: {
    status?: string
    message?: string
    details?: Array<{ errorCode?: string; '@type'?: string }>
  }
}

/**
 * FCM の失敗が、トークンがもう使えないことを表すか。
 * 400 の INVALID_ARGUMENT は、本文が大きすぎるなど送る内容の不備でも返る。そこで端末を消すと、
 * アプリを開き直すまで何も届かなくなるので、FCM がトークンのことだと言っているときだけ true にする。
 */
export function isPermanentlyInvalidToken(status: number, errBody: string): boolean {
  let parsed: FcmErrorBody
  try {
    parsed = JSON.parse(errBody) as FcmErrorBody
  } catch (_) {
    return false
  }
  if ((parsed.error?.details ?? []).some((d) => d.errorCode === 'UNREGISTERED')) return true
  // 404 は、プロジェクトの設定の誤りでも返る。そこで端末を消すと、登録した端末をすべて失う
  return status === 400 && /registration token/i.test(parsed.error?.message ?? '')
}

/** ログに出す、失敗の種類。応答の本文は、送った内容を含むことがあるのでそのまま出さない */
function errorStatus(errBody: string): string {
  try {
    return (JSON.parse(errBody) as FcmErrorBody).error?.status ?? ''
  } catch (_) {
    return ''
  }
}

export type FcmEnv = { FCM_SERVICE_ACCOUNT_JSON: string; FCM_PROJECT_ID: string }

export async function sendFcm(env: FcmEnv, token: string, message: Message): Promise<void> {
  const accessToken = await getAccessToken(env)
  const url = `https://fcm.googleapis.com/v1/projects/${env.FCM_PROJECT_ID}/messages:send`
  const res = await request('FCM send', url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ message: { token, data: message.data, android: androidConfig(message) } }),
  })
  if (res.ok) return
  // 本文を読めなくても、失敗の種類は状態コードで分かる
  const err = await res.text().catch(() => '')
  if (isPermanentlyInvalidToken(res.status, err)) {
    throw new FcmInvalidTokenError(token, res.status, err)
  }
  throw failed(`FCM send failed: ${res.status} ${errorStatus(err)}`, res)
}

/** まとめてよい知らせを、FCM が端末へ届けるのを諦めるまでの長さ。ウィジェットは 15 分ごとにも一覧を取り直す */
const COLLAPSIBLE_TTL = '900s'

function androidConfig({ priority, collapsible }: Message): Record<string, string> {
  // data だけのメッセージは、通常の優先度だと Doze 中にまとめて遅れて届く。
  // 通知として出すものは high にして、端末を起こしてすぐ届ける。
  return { priority, ...(collapsible ? { collapse_key: 'sync', ttl: COLLAPSIBLE_TTL } : {}) }
}

/** つながらなかったときも、一時的な失敗として投げる */
async function request(what: string, url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch (e) {
    throw new FcmRetryableError(`${what} failed: ${e instanceof Error ? e.name : 'unknown'}`, RETRY_AFTER_MS)
  }
}

/** 失敗の応答を例外に直す。429 と 5xx は、空ける長さを付けて、送り直せるものとする */
function failed(message: string, res: Response): Error {
  if (res.status !== 429 && res.status < 500) return new Error(message)
  return new FcmRetryableError(message, retryAfterMs(res.status, res.headers.get('Retry-After'), Date.now()))
}
