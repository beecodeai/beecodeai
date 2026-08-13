import { createServer, type Server } from 'node:http'
import type { Hono } from 'hono'
import { toNodeHandler } from '../http-bridge'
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
  private readonly httpServer: Server
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null
  private startPromise: Promise<{ port: number }> | null = null
  private stopPromise: Promise<void> | null = null
  private listening = false

  constructor(config: DaemonTransportConfig) {
    this.config = config
    this.httpServer = createServer(toNodeHandler(config.app))
  }

  start(): Promise<{ port: number }> {
    if (!this.startPromise) {
      this.startPromise = new Promise((resolve, reject) => {
        const onError = (error: Error) => {
          this.httpServer.off('error', onError)
          reject(error)
        }
        this.httpServer.once('error', onError)
        this.httpServer.listen(this.config.port, this.config.host, () => {
          this.httpServer.off('error', onError)
          const address = this.httpServer.address()
          if (!address || typeof address === 'string') {
            reject(new Error('daemon HTTP server did not expose a TCP address'))
            return
          }
          this.listening = true
          console.log(`Daemon listening on http://${this.config.host}:${address.port}`)
          resolve({ port: address.port })
        })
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
    if (!this.listening) return
    await new Promise<void>((resolve, reject) => {
      this.httpServer.close((error) => {
        if (error) reject(error)
        else resolve()
      })
    })
    this.listening = false
  }
}
