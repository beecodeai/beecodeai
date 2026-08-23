import { WebSocket } from 'ws'
import { z } from 'zod'
import { parseWorkfileRef } from './workfile-ref.js'

const rpcError = z
  .object({ code: z.string(), message: z.string(), data: z.unknown().optional() })
  .strict()
const subscribeResponse = z
  .object({
    type: z.literal('subscribe-response'),
    requestId: z.string(),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: rpcError.optional(),
  })
  .strict()
const unsubscribeResponse = z
  .object({
    type: z.literal('unsubscribe-response'),
    requestId: z.string(),
    ok: z.boolean(),
    error: rpcError.optional(),
  })
  .strict()
const sessionEvent = z.object({ type: z.literal('session-event'), event: z.unknown() }).strict()

export class AcceptanceProductError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message)
  }
}

export interface AcceptanceSessionSubscription {
  close(): Promise<void>
}

export class AcceptanceProductClient {
  private baseUrl: string | null = null

  constructor(private readonly fetcher: typeof fetch = fetch) {}

  bindBaseUrl(baseUrl: string): void {
    const normalized = baseUrl.replace(/\/+$/, '')
    if (this.baseUrl === normalized) return
    if (this.baseUrl !== null) throw new Error('AcceptanceProductClientAlreadyBound')
    this.baseUrl = normalized
  }

  comment(taskId: number, content: string, signal?: AbortSignal) {
    return this.call('comment/create', { taskId, content }, signal)
  }

  interrupt(sessionId: number, signal?: AbortSignal) {
    return this.call('session/interrupt', { sessionId }, signal)
  }

  close(sessionId: number, signal?: AbortSignal) {
    return this.call('session/close', { sessionId }, signal)
  }

  taskEvents(taskId: number, afterEventId: number, signal?: AbortSignal) {
    return this.call('task/getEvents', { taskId, afterEventId }, signal)
  }

  sessionStatus(sessionId: number, signal?: AbortSignal) {
    return this.call('session/status', { sessionId }, signal)
  }

  async readWorkfile(ref: string, signal?: AbortSignal): Promise<string> {
    const location = parseWorkfileRef(ref)
    const response = await this.fetcher(
      `${this.requireBaseUrl()}/api/workfile/${location.computerId}/${location.id}.${location.extension}`,
      signal ? { signal } : undefined,
    )
    if (!response.ok)
      throw new AcceptanceProductError(
        'WorkfileReadFailed',
        `Workfile read failed with HTTP ${response.status}`,
      )
    return response.text()
  }

  async subscribeSession(input: {
    sessionId: number
    lastSeq: number
    onEvent(event: unknown): void | Promise<void>
    signal?: AbortSignal
  }): Promise<AcceptanceSessionSubscription> {
    input.signal?.throwIfAborted()
    const socketUrl = new URL(this.requireBaseUrl())
    socketUrl.protocol = socketUrl.protocol === 'https:' ? 'wss:' : 'ws:'
    socketUrl.pathname = '/api/ws/stream'
    const socket = new WebSocket(socketUrl)
    const subscribeId = crypto.randomUUID()
    const pending = new Map<string, { resolve(): void; reject(error: Error): void }>()
    let closed = false
    const opened = new Promise<void>((resolve, reject) => {
      socket.once('open', resolve)
      socket.once('error', reject)
    })
    const subscribed = new Promise<void>((resolve, reject) => {
      pending.set(subscribeId, { resolve, reject })
    })
    const closeSocket = () => {
      if (closed) return
      closed = true
      socket.close()
    }
    const abort = () => closeSocket()
    input.signal?.addEventListener('abort', abort, { once: true })
    socket.on('message', (raw) => {
      void (async () => {
        let value: unknown
        try {
          value = JSON.parse(raw.toString())
        } catch {
          closeSocket()
          return
        }
        const event = sessionEvent.safeParse(value)
        if (event.success) {
          await input.onEvent(event.data.event)
          return
        }
        const subscribe = subscribeResponse.safeParse(value)
        if (subscribe.success) {
          const waiter = pending.get(subscribe.data.requestId)
          if (!waiter) return
          pending.delete(subscribe.data.requestId)
          if (subscribe.data.ok) waiter.resolve()
          else
            waiter.reject(
              new AcceptanceProductError(
                subscribe.data.error?.code ?? 'InvalidResponse',
                subscribe.data.error?.message ?? 'Session subscription failed',
                subscribe.data.error?.data,
              ),
            )
          return
        }
        const unsubscribe = unsubscribeResponse.safeParse(value)
        if (!unsubscribe.success) return
        const waiter = pending.get(unsubscribe.data.requestId)
        if (!waiter) return
        pending.delete(unsubscribe.data.requestId)
        if (unsubscribe.data.ok) waiter.resolve()
        else
          waiter.reject(
            new AcceptanceProductError(
              unsubscribe.data.error?.code ?? 'InvalidResponse',
              unsubscribe.data.error?.message ?? 'Session unsubscribe failed',
              unsubscribe.data.error?.data,
            ),
          )
      })().catch(() => closeSocket())
    })
    socket.once('close', () => {
      closed = true
      for (const waiter of pending.values()) waiter.reject(new Error('AcceptanceWebSocketClosed'))
      pending.clear()
    })
    try {
      await opened
      socket.send(
        JSON.stringify({
          type: 'subscribe',
          requestId: subscribeId,
          sessionId: input.sessionId,
          lastSeq: input.lastSeq,
        }),
      )
      await subscribed
    } catch (error) {
      closeSocket()
      input.signal?.removeEventListener('abort', abort)
      throw error
    }
    return {
      close: async () => {
        if (closed) return
        const requestId = crypto.randomUUID()
        const done = new Promise<void>((resolve, reject) => {
          pending.set(requestId, { resolve, reject })
        })
        socket.send(JSON.stringify({ type: 'unsubscribe', requestId, sessionId: input.sessionId }))
        await done.finally(() => {
          input.signal?.removeEventListener('abort', abort)
          closeSocket()
        })
      },
    }
  }

  private async call(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    const response = await this.fetcher(`${this.requireBaseUrl()}/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      ...(signal ? { signal } : {}),
    })
    const body: unknown = await response.json()
    if (response.ok) return body
    const parsed = rpcError.safeParse(body)
    if (!parsed.success) throw new AcceptanceProductError('InvalidResponse', 'Invalid RPC response')
    throw new AcceptanceProductError(parsed.data.code, parsed.data.message, parsed.data.data)
  }

  private requireBaseUrl(): string {
    if (this.baseUrl === null) throw new Error('AcceptanceProductClientNotBound')
    return this.baseUrl
  }
}
