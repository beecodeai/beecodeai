/**
 * 系统级静态代理读取：env 未配置时的兜底。
 *
 * - macOS：`scutil --proxy`（HTTP/HTTPS/SOCKS + ExceptionsList）。
 * - Windows：WinINET 注册表静态项（ProxyEnable/ProxyServer/ProxyOverride）。
 * - 其它平台：无系统代理概念，返回 null。
 *
 * PAC/自动代理当前不支持，只标记 `autoConfig`，由调用方显式上报，绝不静默直连。
 */
import { execFileSync } from 'node:child_process'

export interface SystemProxySnapshot {
  httpProxy?: string
  httpsProxy?: string
  allProxy?: string
  noProxy?: string
  autoConfig?: boolean
}

export type ProxyCommandRunner = (file: string, args: string[]) => string

const defaultRunner: ProxyCommandRunner = (file, args) =>
  execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })

function staticProxy(
  scheme: string,
  host: string | undefined,
  port: string | undefined,
): string | undefined {
  if (!host) return undefined
  const trimmed = host.trim()
  if (!trimmed || trimmed === '0.0.0.0') return undefined
  return port && port.trim() ? `${scheme}://${trimmed}:${port.trim()}` : `${scheme}://${trimmed}`
}

/** 解析 `scutil --proxy` 输出为静态代理快照。 */
export function parseScutilProxy(output: string): SystemProxySnapshot | null {
  const values = new Map<string, string>()
  const exceptions: string[] = []
  let inExceptions = false
  for (const raw of output.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('ExceptionsList')) {
      inExceptions = true
      continue
    }
    if (inExceptions) {
      if (line === '}') {
        inExceptions = false
        continue
      }
      const entry = /^\d+\s*:\s*(.+)$/.exec(line)
      if (entry) exceptions.push(entry[1].trim())
      continue
    }
    const kv = /^([A-Za-z]+)\s*:\s*(.+)$/.exec(line)
    if (kv) values.set(kv[1], kv[2].trim())
  }
  const snapshot: SystemProxySnapshot = {}
  // macOS 的 HTTPS 代理也是 HTTP CONNECT 代理，代理协议本身是 http。
  const http = staticProxy('http', values.get('HTTPProxy'), values.get('HTTPPort'))
  const https = staticProxy('http', values.get('HTTPSProxy'), values.get('HTTPSPort'))
  const socks = staticProxy('socks5', values.get('SOCKSProxy'), values.get('SOCKSPort'))
  if (values.get('HTTPEnable') === '1' && http) snapshot.httpProxy = http
  if (values.get('HTTPSEnable') === '1' && https) snapshot.httpsProxy = https
  if (values.get('SOCKSEnable') === '1' && socks) snapshot.allProxy = socks
  if (exceptions.length > 0) snapshot.noProxy = exceptions.join(',')
  if (values.get('ProxyAutoConfigEnable') === '1' || values.get('ProxyAutoConfigURLString'))
    snapshot.autoConfig = true
  return Object.keys(snapshot).length > 0 ? snapshot : null
}

function toProxyUrl(scheme: string, address: string): string {
  return address.includes('://') ? address : `${scheme}://${address}`
}

/** 解析 WinINET 静态项为代理快照。 */
export function parseWinInetProxy(values: {
  proxyEnable?: string
  proxyServer?: string
  proxyOverride?: string
  autoConfigUrl?: string
}): SystemProxySnapshot | null {
  const snapshot: SystemProxySnapshot = {}
  const enabled = (values.proxyEnable ?? '').trim().toLowerCase().endsWith('0x1')
  const server = values.proxyServer?.trim()
  if (enabled && server) {
    let fallback: string | undefined
    for (const raw of server.split(';')) {
      const entry = raw.trim()
      if (!entry) continue
      const eq = entry.indexOf('=')
      if (eq === -1) {
        fallback = entry
        continue
      }
      const scheme = entry.slice(0, eq).trim().toLowerCase()
      const address = entry.slice(eq + 1).trim()
      if (!address) continue
      if (scheme.startsWith('https')) snapshot.httpsProxy = toProxyUrl('http', address)
      else if (scheme.startsWith('socks')) snapshot.allProxy = toProxyUrl('socks5', address)
      else if (scheme.startsWith('http')) snapshot.httpProxy = toProxyUrl('http', address)
      else fallback = address
    }
    if (fallback) {
      const url = toProxyUrl('http', fallback)
      snapshot.httpProxy ??= url
      snapshot.httpsProxy ??= url
    }
  }
  const override = values.proxyOverride?.trim()
  if (override) {
    const exceptions = override
      .split(';')
      .map((item) => item.trim())
      .filter((item) => item && item.toLowerCase() !== '<local>')
    if (exceptions.length > 0) snapshot.noProxy = exceptions.join(',')
  }
  if (values.autoConfigUrl?.trim()) snapshot.autoConfig = true
  return Object.keys(snapshot).length > 0 ? snapshot : null
}

function regValue(output: string, name: string): string | undefined {
  const match = new RegExp(`${name}\\s+REG_\\w+\\s+(.*)$`, 'im').exec(output)
  return match?.[1]?.trim()
}

/** 读取当前平台的静态系统代理；读不到或平台不支持返回 null。 */
export function readSystemProxy(
  platform: string = process.platform,
  run: ProxyCommandRunner = defaultRunner,
): SystemProxySnapshot | null {
  try {
    if (platform === 'darwin') return parseScutilProxy(run('scutil', ['--proxy']))
    if (platform === 'win32') {
      const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
      const query = (name: string): string => {
        try {
          return run('reg', ['query', key, '/v', name])
        } catch {
          return ''
        }
      }
      return parseWinInetProxy({
        proxyEnable: regValue(query('ProxyEnable'), 'ProxyEnable'),
        proxyServer: regValue(query('ProxyServer'), 'ProxyServer'),
        proxyOverride: regValue(query('ProxyOverride'), 'ProxyOverride'),
        autoConfigUrl: regValue(query('AutoConfigURL'), 'AutoConfigURL'),
      })
    }
  } catch {
    return null
  }
  return null
}
