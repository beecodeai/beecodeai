/**
 * Logger 接口 + ConsoleLogger 默认实现
 *
 * 零外部依赖。通过 createClient 注入，不暴露在公共 API 上。
 */

export interface Logger {
  trace(msg: string, ctx?: Record<string, unknown>): void
  debug(msg: string, ctx?: Record<string, unknown>): void
  info(msg: string, ctx?: Record<string, unknown>): void
  warn(msg: string, ctx?: Record<string, unknown>): void
  error(msg: string, ctx?: Record<string, unknown>): void
}

export class ConsoleLogger implements Logger {
  trace(msg: string, ctx?: Record<string, unknown>): void {
    console.debug(this.format('trace', msg, ctx))
  }

  debug(msg: string, ctx?: Record<string, unknown>): void {
    console.debug(this.format('debug', msg, ctx))
  }

  info(msg: string, ctx?: Record<string, unknown>): void {
    console.info(this.format('info', msg, ctx))
  }

  warn(msg: string, ctx?: Record<string, unknown>): void {
    console.warn(this.format('warn', msg, ctx))
  }

  error(msg: string, ctx?: Record<string, unknown>): void {
    console.error(this.format('error', msg, ctx))
  }

  private format(level: string, msg: string, ctx?: Record<string, unknown>): string {
    const ts = new Date().toISOString()
    const traceId = ctx?.traceId as string | undefined
    const tracePart = traceId ? ` [trace=${traceId}]` : ''
    const ctxPart = ctx ? ` ${JSON.stringify(ctx)}` : ''
    return `[${ts}] [sdk:${level}]${tracePart} ${msg}${ctxPart}`
  }
}
