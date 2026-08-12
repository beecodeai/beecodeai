import type { AddressInfo } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'

type RelayEvent = { type: string; sessionId: string; seq: number; data: unknown }
type ClientFrame = { type?: string; requestId?: string; sessionId?: string; lastSeq?: number }

export class FakeRelayServer {
  private readonly server: WebSocketServer
  private readonly replay = new Map<string, RelayEvent[]>()
  private readonly errors = new Map<string, string>()
  readonly subscribeFrames: Array<{ sessionId: string; lastSeq: number }> = []
  readonly unsubscribeFrames: string[] = []
  connectionCount = 0

  private constructor(server: WebSocketServer) {
    this.server = server
    server.on('connection', (socket) => {
      this.connectionCount++
      socket.on('message', (raw) => this.handle(socket, JSON.parse(raw.toString()) as ClientFrame))
    })
  }

  static async start(): Promise<FakeRelayServer> {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve)
      server.once('error', reject)
    })
    return new FakeRelayServer(server)
  }

  get url(): string {
    return `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}/api/ws/stream`
  }

  setReplay(sessionId: string, events: RelayEvent[]): void {
    this.replay.set(sessionId, events)
  }

  setError(sessionId: string, code: string): void {
    this.errors.set(sessionId, code)
  }

  live(event: RelayEvent): void {
    this.broadcast({ type: 'session-event', event })
  }

  disconnectClients(): void {
    for (const socket of this.server.clients) socket.close(1012, 'relay restart')
  }

  async stop(): Promise<void> {
    for (const socket of this.server.clients) socket.terminate()
    await new Promise<void>((resolve, reject) =>
      this.server.close((error) => (error ? reject(error) : resolve())),
    )
  }

  private handle(socket: WebSocket, frame: ClientFrame): void {
    if (frame.type === 'subscribe' && frame.requestId && frame.sessionId) {
      const lastSeq = frame.lastSeq ?? 0
      this.subscribeFrames.push({ sessionId: frame.sessionId, lastSeq })
      const code = this.errors.get(frame.sessionId)
      if (code) {
        socket.send(
          JSON.stringify({
            type: 'subscribe-response',
            requestId: frame.requestId,
            ok: false,
            error: { code, message: `fake ${code}` },
          }),
        )
        return
      }
      for (const event of this.replay.get(frame.sessionId) ?? []) {
        if (event.seq > lastSeq) socket.send(JSON.stringify({ type: 'session-event', event }))
      }
      socket.send(
        JSON.stringify({
          type: 'subscribe-response',
          requestId: frame.requestId,
          ok: true,
          result: { status: 'running' },
        }),
      )
      return
    }
    if (frame.type === 'unsubscribe' && frame.requestId && frame.sessionId) {
      this.unsubscribeFrames.push(frame.sessionId)
      socket.send(
        JSON.stringify({ type: 'unsubscribe-response', requestId: frame.requestId, ok: true }),
      )
    }
  }

  private broadcast(frame: unknown): void {
    const raw = JSON.stringify(frame)
    for (const socket of this.server.clients) {
      if (socket.readyState === WebSocket.OPEN) socket.send(raw)
    }
  }
}
