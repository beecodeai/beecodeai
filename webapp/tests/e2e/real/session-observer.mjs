import { WebSocket } from 'ws'

/**
 * webapp 真实 E2E 的本地会话事件观察器（测试专用）。
 *
 * 与 deploy/acceptance/verifier/{event-observer,scenario-support}.mjs 中 webapp 用到的部分行为一致；
 * 硬边界（顶层模块互不 import）下 webapp 自带一份，只服务 webapp 测试，不进入产品代码。
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 与 src/lib/sdk/ws-transport.ts 的 Human 子协议同值。 */
function humanWebSocketProtocols(token) {
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('Human Session token is required for WebSocket')
  }
  return ['beecodeai.session', `beecodeai.token.${token}`]
}

export class EventObserver {
  constructor({ serverUrl, token, origin = serverUrl }) {
    const url = new URL(serverUrl)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.pathname = '/api/ws/stream'
    this.url = url.toString()
    this.origin = origin
    this.protocols = humanWebSocketProtocols(token)
    this.frames = []
    this.waiters = new Set()
    this.requestSequence = 0
    this.terminalError = null
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.socket = new WebSocket(this.url, this.protocols, { origin: this.origin })
      this.socket.once('open', resolve)
      this.socket.once('error', reject)
      this.socket.on('error', (error) => this.fail(error))
      this.socket.on('message', (raw) => {
        let frame
        try {
          frame = JSON.parse(raw.toString())
        } catch {
          this.fail(new Error('Server WebSocket sent malformed JSON'))
          this.socket.terminate()
          return
        }
        this.frames.push(frame)
        for (const waiter of [...this.waiters]) waiter.onFrame(frame)
      })
    })
  }

  fail(error) {
    if (this.terminalError) return
    this.terminalError = error instanceof Error ? error : new Error(String(error))
    for (const waiter of [...this.waiters]) waiter.onError(this.terminalError)
  }

  nextRequestId() {
    this.requestSequence += 1
    return `runtime-test-${this.requestSequence}`
  }

  async sendAndWait(frame, responseType) {
    const requestId = this.nextRequestId()
    this.socket.send(JSON.stringify({ ...frame, requestId }))
    const response = await this.waitFor(
      (item) => item.type === responseType && item.requestId === requestId,
    )
    if (response.ok !== true) {
      throw new Error(
        `${response.error?.code ?? 'SubscriptionFailed'}: ${response.error?.message ?? ''}`,
      )
    }
    return response
  }

  subscribeSession(sessionId, lastSeq = 0) {
    return this.sendAndWait({ type: 'subscribe', sessionId, lastSeq }, 'subscribe-response')
  }

  waitFor(predicate, { timeoutMs = 30_000, fromIndex = 0, label = 'Product fact' } = {}) {
    if (this.terminalError) return Promise.reject(this.terminalError)
    const existing = this.frames.slice(fromIndex).find(predicate)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      let timer
      const finish = (operation) => {
        clearTimeout(timer)
        this.waiters.delete(waiter)
        operation()
      }
      const waiter = {
        onError: (error) => finish(() => reject(error)),
        onFrame: (frame) => {
          if (!predicate(frame)) return
          finish(() => resolve(frame))
        },
      }
      timer = setTimeout(() => {
        finish(() => reject(new Error(`${label} deadline exceeded`)))
      }, timeoutMs)
      this.waiters.add(waiter)
    })
  }

  close() {
    this.socket?.close()
  }
}

export async function waitForSessionEvent(observer, sessionId, predicate, label, options = {}) {
  const frame = await observer.waitFor(
    (item) =>
      item.type === 'session-event' &&
      isRecord(item.event) &&
      item.event.sessionId === sessionId &&
      predicate(item.event),
    { timeoutMs: 120_000, label, ...options },
  )
  if (!isRecord(frame.event)) throw new Error(`${label} returned an invalid frame`)
  return frame.event
}

export function completedTurn(event) {
  return event.type === 'TurnEnded' && isRecord(event.data) && event.data.outcome === 'completed'
}

export function isUserPromptContaining(event, expected) {
  return (
    event.type === 'UserPrompt' &&
    isRecord(event.data) &&
    typeof event.data.text === 'string' &&
    event.data.text.includes(expected)
  )
}
