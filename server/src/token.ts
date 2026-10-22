import { createHmac, timingSafeEqual } from 'node:crypto'

/** 签名保留 16 字节（128-bit），base64url 后 22 字符。 */
export const SIGNATURE_BYTES = 16

/** 秒级时间戳的唯一转换入口；token 里的时间统一是秒。 */
export function nowSeconds(now: number = Date.now()): number {
  return Math.floor(now / 1000)
}

/** token 第三段签名：HMAC-SHA256 截断到 16 字节后 base64url；截断是内部细节。 */
export function tokenSignature(key: Buffer, payload: string): string {
  return createHmac('sha256', key)
    .update(payload, 'utf8')
    .digest()
    .subarray(0, SIGNATURE_BYTES)
    .toString('base64url')
}

// 三段 <id>.<签发时间(秒)>.<sig22>：id 无前导零，时间与签名形状固定，避免解析歧义。
const TOKEN = /^([1-9]\d*)\.(\d+)\.([A-Za-z0-9_-]{22})$/

export type ParsedToken = { id: number; time: number; signature: string }

export function formatToken(id: number, time: number, signature: string): string {
  return `${id}.${time}.${signature}`
}

/** 解析并校验形状：正整数 id、安全整数 time、22 字符签名。 */
export function parseToken(value: string | undefined): ParsedToken | null {
  const match = TOKEN.exec(value ?? '')
  if (!match) return null
  const id = Number(match[1])
  const time = Number(match[2])
  if (!Number.isSafeInteger(id) || !Number.isSafeInteger(time)) return null
  return { id, time, signature: match[3]! }
}

export function signatureEquals(actual: string, expected: string): boolean {
  const left = Buffer.from(actual, 'utf8')
  const right = Buffer.from(expected, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}
