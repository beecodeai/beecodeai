import { postgresSqlState } from './postgres-errors.js'

/**
 * catch 里的统一日志出口：至少留一条，且不打印整个 error 对象。
 *
 * 为什么不打 error 本身：pg / drizzle 的错误对象会把 client 挂在身上，client 的
 * connectionParameters 带明文口令；直接把 error 丢进日志等于每次数据库抖动写一次口令。
 * 这里只取 message 与错误码，足够定位是哪类失败。
 *
 * 资源释放类（close / cancel / abort）用 'debug'，其它用 'warn'。
 */
export function logCatch(scope: string, error: unknown, level: 'debug' | 'warn' = 'warn'): void {
  const value = error instanceof Error ? error.message : String(error)
  const code = postgresSqlState(error) || errorCode(error)
  const detail = code ? { scope, message: value, code } : { scope, message: value }
  if (level === 'debug') console.debug('[catch]', detail)
  else console.warn('[catch]', detail)
}

function errorCode(error: unknown): string {
  if (typeof error !== 'object' || error === null) return ''
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : ''
}
