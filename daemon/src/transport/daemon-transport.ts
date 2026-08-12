import { createServer, type Server } from 'node:http'
import type { Hono } from 'hono'
import { WebSocketServer } from 'ws'
import { handleStreamWebSocket } from '../handlers/ws-stream'
import { MAX_BODY_BYTES, toNodeHandler } from '../http-bridge'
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
  private readonly streamWss: WebSocketServer
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null
  private startPromise: Promise<{ port: number }> | null = null
  private stopPromise: Promise<void> | null = null
  private listening = false

  constructor(config: DaemonTransportConfig) {
    this.config = config
    this.httpServer = createServer(toNodeHandler(config.app))
    this.streamWss = new WebSocketServer({
      server: this.httpServer,
      path: '/ws/stream',
      maxPayload: MAX_BODY_BYTES,
    })
    this.streamWss.on('connection', (ws, req) => {
      handleStreamWebSocket(ws, req, config.registry)
    })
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
          console.log(`Agent daemon listening on http://${this.config.host}:${this.config.port}`)
          resolve({ port: address.port })
        })
      })
    }
    return this.startPromise
  }

  startKeepalive(): void {
    if (this.keepaliveTimer) return
    this.keepaliveTimer = setInterval(() => {
      for (const ws of this.streamWss.clients) {
        if (ws.readyState === ws.OPEN) ws.ping()
      }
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
    for (const ws of this.streamWss.clients) ws.terminate()
    await new Promise<void>((resolve) => {
      this.streamWss.close((error) => {
        if (error) console.error('Stream WSS close error:', error.message)
        resolve()
      })
    })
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
