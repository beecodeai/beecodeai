import type { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'

/** HTTP 桥接层写入、app-builder 读取的来源 IP 内部头。 */
export const CLIENT_IP_HEADER = 'x-beecodeai-client-ip'

/** 来源 IP 解析模式：direct=只信 socket；internal-proxy=信反代覆盖的 X-Forwarded-For。 */
export type ClientIpMode = 'direct' | 'internal-proxy'

export const DEFAULT_CLIENT_IP_MODE: ClientIpMode = 'direct'

/** 仅 internal-proxy 开；缺省/非法值 fail-closed 为 direct（不信任何头）。 */
export function parseClientIpMode(raw: string | undefined): ClientIpMode {
  return raw?.trim() === 'internal-proxy' ? 'internal-proxy' : 'direct'
}

const IPV4_MAPPED_PREFIX = '::ffff:'

/** 去掉 IPv4-mapped IPv6 前缀（大小写不敏感）；空值或去前缀后为空返回 undefined。 */
export function normalizeIp(raw: string | null | undefined): string | undefined {
  const value = raw?.trim()
  if (!value) return undefined
  const normalized = value.toLowerCase().startsWith(IPV4_MAPPED_PREFIX)
    ? value.slice(IPV4_MAPPED_PREFIX.length)
    : value
  return normalized || undefined
}

/**
 * 解析逗号分隔的多值头。Node 对重复头行已按 ", " 合并为单个 string，
 * Array 分支仅用于 IncomingHttpHeaders 的 string | string[] 类型收窄。
 */
function headerTokens(raw: string | string[] | undefined): string[] {
  const joined = Array.isArray(raw) ? raw.join(',') : raw
  return joined
    ? joined
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.length > 0)
    : []
}

/** 归一 + 语法校验后的 token（net.isIP 过滤 "abc"/"unknown" 等垃圾值）。 */
function validTokens(raw: string | string[] | undefined): string[] {
  return headerTokens(raw)
    .map((token) => normalizeIp(token))
    .filter((token): token is string => token !== undefined && isIP(token) !== 0)
}

/**
 * 解析来源 IP：
 * - direct：只取 socket 对端，不读任何请求头，保留内网/Tailscale。
 * - internal-proxy：取前置代理覆盖的 X-Forwarded-For 最左有效 IP，保留内网；取不到回落 socket。
 * 取不到返回 undefined（调用方负责删除内部头）。
 */
export function resolveSourceIp(req: IncomingMessage, mode: ClientIpMode): string | undefined {
  const socketIp = normalizeIp(req.socket.remoteAddress)
  if (mode === 'direct') return socketIp
  return validTokens(req.headers['x-forwarded-for'])[0] ?? socketIp
}
