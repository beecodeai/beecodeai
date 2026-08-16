import { randomUUID } from 'node:crypto'
import type { Hono } from 'hono'
import { MAX_BODY_BYTES } from '../http-bridge'
import { emitRequestFact } from '../request-fact'
import type { SessionRegistry } from '../session/registry'

const KEEPALIVE_INTERVAL_MS = 60_000

export interface DaemonTransportConfig {
  host: string
  port: number
  app: Hono
  registry: SessionRegistry
}

export class DaemonTransport {
  private readonly config: DaemonTransportConfig
  private httpServer: Bun.Server<unknown> | null = null
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null
  private startPromise: Promise<{ port: number }> | null = null
  private stopPromise: Promise<void> | null = null

  constructor(config: DaemonTransportConfig) {
    this.config = config
  }

  start(): Promise<{ port: number }> {
    if (!this.startPromise) {
      this.startPromise = Promise.resolve().then(() => {
        this.httpServer = Bun.serve({
          hostname: this.config.host,
          port: this.config.port,
          maxRequestBodySize: MAX_BODY_BYTES,
          fetch: async (request) => {
            const response = await this.config.app.fetch(request)
            emitRequestFact({
              endpointRole: 'daemon',
              requestId: request.headers.get('X-Request-Id')?.trim() || randomUUID(),
              method: request.method,
              path: new URL(request.url).pathname,
              status: response.status,
              at: Date.now(),
            })
            return response
          },
        })
        const port = this.httpServer.port
        if (port === undefined) throw new Error('daemon HTTP server did not expose a TCP port')
        console.log(`Daemon listening on http://${this.config.host}:${port}`)
        return { port }
      })
    }
    return this.startPromise
  }

  startKeepalive(): void {
    if (this.keepaliveTimer) return
    this.keepaliveTimer = setInterval(() => {
      // HTTP keepalive requires no application heartbeat.
    }, KEEPALIVE_INTERVAL_MS)
  }

  stopKeepalive(): void {
    if (!this.keepaliveTimer) return
    clearInterval(this.keepaliveTimer)
    this.keepaliveTimer = null
  }

  stop(): Promise<void> {
    if (!this.stopPromise) this.stopPromise = this.performStop()
    return this.stopPromise
  }

  private async performStop(): Promise<void> {
    this.stopKeepalive()
    if (!this.httpServer) return
    await this.httpServer.stop(true)
    this.httpServer = null
  }
}
