import { WebSocket } from 'ws'
import { humanWebSocketProtocols } from '../environment/readiness.mjs'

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

  subscribeTask(taskId, lastEventId = 0) {
    return this.sendAndWait(
      { type: 'subscribe-task', taskId, lastEventId },
      'subscribe-task-response',
    )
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
