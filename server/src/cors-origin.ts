import type { MiddlewareHandler } from 'hono'
import { cors } from 'hono/cors'

/**
 * 各客户端壳的固定 Origin：页面由壳内本地资源提供，接口请求跨源打到 Server。
 * 与壳的配置绑定（见注释里的来源），改壳即改这里；Web 页面与接口同源（Server 直出或 vite 代理），不需要 CORS。
 */
export const CLIENT_SHELL_ORIGINS = [
  'http://localhost', // Android WebView：capacitor.config.ts 的 androidScheme 'http'
  'capacitor://localhost', // iOS WebView：Capacitor 默认 iosScheme 'capacitor'
  'tauri://localhost', // 桌面 macOS / Linux
  'http://tauri.localhost', // 桌面 Windows
] as const

const CORS_ORIGINS_ENV = 'BEECODEAI_SERVER_CORS_ORIGINS'

/** '*' 表示显式放开为通配（用于需要任意来源的部署）；其余情况是精确匹配的 Origin 列表。 */
export type CorsOriginPolicy = '*' | string[]

/**
 * 允许的跨源来源：客户端壳 Origin + 环境变量里额外配置的来源（仅跨服务器 Web 需要）。
 * 环境变量值为 '*'（或含 '*'）时整体放开为通配；非法值在启动阶段直接失败。
 */
export function resolveCorsOrigins(env: NodeJS.ProcessEnv = process.env): CorsOriginPolicy {
  const raw = env[CORS_ORIGINS_ENV]?.trim()
  if (!raw) return [...CLIENT_SHELL_ORIGINS]
  const values = raw
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
  if (values.includes('*')) return '*'
  return [...new Set([...CLIENT_SHELL_ORIGINS, ...values.map(parseOrigin)])]
}

function parseOrigin(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${CORS_ORIGINS_ENV} 含非法 Origin：${value}`)
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  ) {
    throw new Error(
      `${CORS_ORIGINS_ENV} 只接受 http(s) Origin（scheme://host[:port]）或 *：${value}`,
    )
  }
  return url.origin
}

/** /api/* 的跨源策略：精确匹配白名单，命中回该 Origin；未命中和无 Origin 都不回 Allow-Origin。 */
export function apiCors(env: NodeJS.ProcessEnv = process.env): MiddlewareHandler {
  return cors({
    origin: resolveCorsOrigins(env),
    allowMethods: ['GET', 'POST', 'OPTIONS'],
    allowHeaders: [
      'Authorization',
      'Content-Type',
      'X-Request-Id',
      'X-BeeCodeAI-Caller-Session-Id',
    ],
    exposeHeaders: ['Content-Length', 'Content-Disposition', 'Content-Range', 'Accept-Ranges'],
  })
}
