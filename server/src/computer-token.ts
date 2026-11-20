import { timingSafeEqual } from 'node:crypto'
import { sha256 } from './hash.js'

/**
 * 电脑令牌格式：`<computerId>.<32 字节随机数的 base64url>`（43 字符）。
 * 协议与 Daemon 配置格式不变；Server 只在落库前换成 sha256 摘要。
 */
export const COMPUTER_TOKEN_PATTERN = /^([1-9][0-9]*)\.([A-Za-z0-9_-]{43})$/

export function computerTokenHash(token: string): Buffer {
  return sha256(token)
}

/**
 * 摘要比较：只接受 32 字节，长度不符直接失败（fail closed）。
 * 直连认证与隧道 WS 升级共用，避免两处规则漂移。
 */
export function computerTokenMatches(
  stored: Buffer | Uint8Array | null | undefined,
  token: string,
): boolean {
  if (stored === null || stored === undefined) return false
  const hash = Buffer.from(stored)
  if (hash.length !== 32) return false
  return timingSafeEqual(hash, computerTokenHash(token))
}
