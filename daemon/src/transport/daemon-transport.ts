import type { Hono } from 'hono'
import type { SessionRegistry } from '../session/registry'
import { handleDaemonRequest } from './daemon-http-handler'

export const DAEMON_HTTP_IDLE_TIMEOUT_SECONDS = 255

export interface DaemonTransportConfig {
  host: string
  port: number
  app: Hono
  registry: SessionRegistry
}

export class DaemonTransport {
  private readonly config: DaemonTransportConfig
  private httpServer: Bun.Server<unknown> | null = null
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
          idleTimeout: DAEMON_HTTP_IDLE_TIMEOUT_SECONDS,
          fetch: (request) => handleDaemonRequest(this.config.app, request),
        })
        const port = this.httpServer.port
        if (port === undefined) throw new Error('daemon HTTP server did not expose a TCP port')
        console.log(`Daemon listening on http://${this.config.host}:${port}`)
        return { port }
      })
    }
    return this.startPromise
  }

  stop(): Promise<void> {
    if (!this.stopPromise) this.stopPromise = this.performStop()
    return this.stopPromise
  }

  private async performStop(): Promise<void> {
    if (!this.httpServer) return
    await this.httpServer.stop(true)
    this.httpServer = null
  }
}
