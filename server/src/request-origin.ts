import type { IncomingMessage } from 'node:http'
import type { ClientIpMode } from './client-ip.js'

/** HTTP 桥接层写入、app-builder 读取的「访问者实际使用的 Server 地址」内部头。 */
export const REQUEST_ORIGIN_HEADER = 'x-beecodeai-request-origin'

function firstHeader(raw: string | string[] | undefined): string | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw
  return value?.split(',')[0]?.trim() || undefined
}

/** 只接受合法 host[:port]（域名/IPv4/[IPv6]），拒绝 userinfo、路径、空白与控制字符。 */
const HOST_PATTERN = /^[A-Za-z0-9.-]+(:[0-9]{1,5})?$|^\[[0-9A-Fa-f:.]+\](:[0-9]{1,5})?$/

export function isValidHost(value: string): boolean {
  if (!HOST_PATTERN.test(value)) return false
  try {
    const url = new URL(`http://${value}`)
    return (
      url.host.toLowerCase() === value.toLowerCase() &&
      url.pathname === '/' &&
      !url.username &&
      !url.password
    )
  } catch {
    return false
  }
}

/**
 * 解析「这次请求访问者实际使用的 Server origin」：
 * - direct：Host + http（Server 自身终止连接）。
 * - internal-proxy：信任反代覆盖的 X-Forwarded-Host / X-Forwarded-Proto（仅 http/https）。
 * 取不到返回 undefined（桥接层负责删除内部头）。
 */
export function resolveRequestOrigin(req: IncomingMessage, mode: ClientIpMode): string | undefined {
  const forwardedHost = firstHeader(req.headers['x-forwarded-host'])
  const forwardedProto = firstHeader(req.headers['x-forwarded-proto'])
  const host =
    mode === 'internal-proxy' && forwardedHost ? forwardedHost : firstHeader(req.headers.host)
  if (!host || !isValidHost(host)) return undefined
  const protoCandidate =
    mode === 'internal-proxy' && forwardedProto ? forwardedProto.toLowerCase() : 'http'
  const proto = protoCandidate === 'https' ? 'https' : 'http'
  try {
    return new URL(`${proto}://${host}`).origin
  } catch {
    return undefined
  }
}
