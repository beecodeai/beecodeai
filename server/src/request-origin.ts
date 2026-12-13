import type { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'
import type { ClientIpMode } from './client-ip.js'

/** HTTP 桥接层写入、app-builder 读取的「访问者实际使用的 Server 地址」内部头。 */
export const REQUEST_ORIGIN_HEADER = 'x-beecodeai-request-origin'

function firstHeader(raw: string | string[] | undefined): string | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw
  return value?.split(',')[0]?.trim() || undefined
}

/**
 * 只接受合法 host[:port]（域名/IPv4/[IPv6]），拒绝 userinfo、路径、空白与控制字符；
 * 字符集含 `_`，兼容 Docker/内网里常见但不严格合规的机器名。
 */
const HOST_PATTERN = /^[A-Za-z0-9._-]+(:[0-9]{1,5})?$|^\[[0-9A-Fa-f:.]+\](:[0-9]{1,5})?$/

export function isValidHost(value: string): boolean {
  if (!HOST_PATTERN.test(value)) return false
  try {
    // 借 URL 解析器校验端口范围等语义；不能比较解析后的 host 与输入是否相等：
    // 显式默认端口（http 的 :80、https 的 :443）会被解析器归一化掉（url.host 不再带端口），
    // 那是合法 host，等值比较会把它误判为非法并让地址回落到部署配置。
    new URL(`http://${value}`)
    return true
  } catch {
    return false
  }
}

/** 本机地址只对这台机器有效：写进给别人打开的链接，对方一定打不开。 */
function isLocalHostname(hostname: string): boolean {
  const host = hostname.startsWith('[') ? hostname.slice(1, -1) : hostname
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1' ||
    (isIP(host) === 4 && host.startsWith('127.'))
  )
}

/**
 * 生成「给别人用」的地址的基地址：
 * 优先用本次请求访问者实际使用的地址（对方最可能可达）；
 * 本机地址对别人不可达，回落到调用方给的部署配置地址（分享链接用 PUBLIC_URL）。
 */
export function resolveReachableOrigin(
  requestOrigin: string | undefined,
  fallbackUrl: string,
): string {
  if (!requestOrigin) return fallbackUrl
  const origin = new URL(requestOrigin)
  return isLocalHostname(origin.hostname) ? fallbackUrl : origin.origin
}

/** 该地址是否只对本机有效：部署配置也可能配成本机地址（安装器探测不到局域网地址时就是如此）。 */
export function isLocalUrl(value: string): boolean {
  try {
    return isLocalHostname(new URL(value).hostname)
  } catch {
    return false
  }
}

/**
 * 安装命令与配置码里写的 Server 地址（daemon 要在另一台电脑上用它回连）：
 * 访问地址优先；本机地址对别的电脑不可达，改用部署指定的 daemon 地址 INTERNAL_URL；
 * INTERNAL_URL 自己也是本机地址时（安卓内置 Server 就是这种配置）退到 PUBLIC_URL。
 */
export function resolveInstallOrigin(
  requestOrigin: string | undefined,
  internalUrl: string,
  publicUrl: string,
): string {
  return resolveReachableOrigin(requestOrigin, isLocalUrl(internalUrl) ? publicUrl : internalUrl)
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
