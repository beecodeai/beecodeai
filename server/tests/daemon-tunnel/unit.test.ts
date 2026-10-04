import { EventEmitter } from 'node:events'
import type { Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { logHttpIn, logHttpOut } from '../../../daemon/src/request-logger.js'
import {
  DaemonTunnelRegistry,
  daemonBusyResponse,
  isSubscriptionPath,
  TUNNEL_PING_INTERVAL_MS,
  TUNNEL_PING_MISS_LIMIT,
  TunnelConcurrency,
} from '../../src/daemon-tunnel.js'
import { errorCodeToHttpStatus } from '../../src/errors.js'
import { attachUpgradeDispatcher, type UpgradeHandler } from '../../src/ws-upgrade.js'
import { HOP_BY_HOP_HEADERS, stripHopByHopHeaders } from '../fixtures/daemon-seam/hop-by-hop.js'
import { isAccessLogLine } from './harness.js'

describe('hop-by-hop headers', () => {
  it('strips hop-by-hop but keeps content-length and business headers', () => {
    const headers = new Headers()
    for (const name of HOP_BY_HOP_HEADERS) headers.set(name, 'x')
    headers.set('content-length', '11')
    headers.set('content-type', 'text/event-stream')
    headers.set('x-request-id', 'r1')
    const out = stripHopByHopHeaders(headers)
    for (const name of HOP_BY_HOP_HEADERS) expect(out.has(name)).toBe(false)
    expect(out.get('content-length')).toBe('11')
    expect(out.get('content-type')).toBe('text/event-stream')
    expect(out.get('x-request-id')).toBe('r1')
  })
})

describe('TunnelConcurrency', () => {
  it('queues RPC, reports busy at capacity, and transfers a slot on release', async () => {
    const pool = new TunnelConcurrency({ maxInflightRpc: 1, maxQueuedRpc: 1, maxSubscriptions: 1 })
    expect(pool.tryAcquire('rpc')).toBe('acquired')
    expect(pool.tryAcquire('rpc')).toBe('queued')
    const waiting = pool.waitForRpcSlot(undefined)
    expect(pool.tryAcquire('rpc')).toBe('busy')
    expect(pool.stats()).toEqual({ inflightRpc: 1, queuedRpc: 1, subscriptions: 0 })
    pool.release('rpc')
    await waiting
    expect(pool.stats()).toEqual({ inflightRpc: 1, queuedRpc: 0, subscriptions: 0 })
    pool.release('rpc')
    expect(pool.stats()).toEqual({ inflightRpc: 0, queuedRpc: 0, subscriptions: 0 })
  })

  it('rejects a queued waiter when its signal aborts and frees the queue entry', async () => {
    const pool = new TunnelConcurrency({ maxInflightRpc: 1, maxQueuedRpc: 4, maxSubscriptions: 1 })
    expect(pool.tryAcquire('rpc')).toBe('acquired')
    expect(pool.tryAcquire('rpc')).toBe('queued')
    const controller = new AbortController()
    const waiting = pool.waitForRpcSlot(controller.signal)
    controller.abort()
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
    expect(pool.stats().queuedRpc).toBe(0)
  })

  it('keeps subscriptions independent from RPC slots', () => {
    const pool = new TunnelConcurrency({ maxInflightRpc: 1, maxQueuedRpc: 0, maxSubscriptions: 2 })
    expect(pool.tryAcquire('subscription')).toBe('acquired')
    expect(pool.tryAcquire('rpc')).toBe('acquired')
    expect(pool.tryAcquire('subscription')).toBe('acquired')
    expect(pool.tryAcquire('subscription')).toBe('busy')
    expect(pool.tryAcquire('rpc')).toBe('busy')
  })
})

describe('DaemonBusy', () => {
  it('maps to HTTP 503 and is delivered as a fetch Response, not a throw', async () => {
    expect(errorCodeToHttpStatus('DaemonBusy')).toBe(503)
    const response = daemonBusyResponse()
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ code: 'DaemonBusy', message: 'Daemon tunnel is busy' })
  })

  it('classifies only messagesStream as a subscription path', () => {
    expect(isSubscriptionPath('/api/daemon/session/messagesStream')).toBe(true)
    expect(isSubscriptionPath('/api/daemon/session/messages')).toBe(false)
    expect(isSubscriptionPath('/api/daemon/computer/verify')).toBe(false)
  })
})

describe('upgrade dispatcher', () => {
  function dispatch(handlers: Record<string, UpgradeHandler>, url: string) {
    const emitter = new EventEmitter()
    attachUpgradeDispatcher(emitter as unknown as Server, handlers)
    const listener = emitter.listeners('upgrade')[0] as (
      req: unknown,
      socket: unknown,
      head: Buffer,
    ) => void
    const socket = {
      destroyed: false,
      destroy() {
        this.destroyed = true
      },
    }
    listener({ url, headers: {} }, socket as unknown as Duplex, Buffer.alloc(0))
    return socket
  }

  it('routes a known path exactly once and destroys unknown paths', () => {
    const handler = vi.fn()
    const routed = dispatch({ '/api/ws/daemon': handler }, '/api/ws/daemon')
    expect(handler).toHaveBeenCalledTimes(1)
    expect(routed.destroyed).toBe(false)
    const unknown = dispatch({ '/api/ws/daemon': handler }, '/api/ws/other')
    expect(handler).toHaveBeenCalledTimes(1)
    expect(unknown.destroyed).toBe(true)
  })
})

describe('daemon access log filter', () => {
  it('matches lines produced by the real daemon request logger (all levels)', () => {
    const lines: string[] = []
    const spies = [
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
        lines.push(String(line))
      }),
      vi.spyOn(console, 'warn').mockImplementation((line: unknown) => {
        lines.push(String(line))
      }),
      vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
        lines.push(String(line))
      }),
    ]
    try {
      logHttpIn('rid-1', 'POST', '/api/daemon/computer/verify', 46, '127.0.0.1')
      logHttpOut('rid-1', 'POST', '/api/daemon/computer/verify', 200, 0, 20)
      logHttpOut('rid-2', 'POST', '/api/daemon/computer/verify', 404, 1, 10, '{"code":"NotFound"}')
      logHttpOut('rid-3', 'POST', '/api/daemon/computer/verify', 500, 1, 10)
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
    expect(lines).toHaveLength(4)
    expect(lines.filter((line) => line.startsWith('[INFO]'))).toHaveLength(2)
    expect(lines.filter((line) => line.startsWith('[WARN]'))).toHaveLength(1)
    expect(lines.filter((line) => line.startsWith('[ERROR]'))).toHaveLength(1)
    for (const line of lines) expect(isAccessLogLine(line)).toBe(true)
  })

  it('accepts explicit in/out forms and rejects look-alikes', () => {
    for (const line of [
      '[INFO] rid=1 http=in method=POST path=/x reqBytes=1 client=-',
      '[WARN] rid=2 http=out method=POST path=/x status=404 durationMs=1 respBytes=10 body=...',
      '[ERROR] rid=3 http=out method=POST path=/x status=500 durationMs=1 respBytes=0',
    ])
      expect(isAccessLogLine(line)).toBe(true)
    expect(isAccessLogLine('[INFO] rid=4 http=input method=POST path=/x')).toBe(false)
  })

  it('does not match markers, protocol failures, or already-prefixed stderr', () => {
    for (const line of [
      'SEAM_REGISTERED',
      'SEAM_STREAM_CANCELLED',
      'SEAM_CONNECT_ERROR boom',
      'Protocol error: ERR_HTTP2_STREAM_ERROR',
      'GOAWAY received',
      '[daemon-tunnel] connected computerId=4242',
      'STDERR [WARN] rid=2 http=out method=POST path=/x status=404 durationMs=1 respBytes=10',
    ])
      expect(isAccessLogLine(line)).toBe(false)
  })
})

describe('tunnel heartbeat dead detection', () => {
  it('terminates the tunnel after pingMissLimit missed pongs and reports offline', async () => {
    const notePersistedEvidence = vi.fn()
    const registry = new DaemonTunnelRegistry(
      { computerReachability: { notePersistedEvidence } } as never,
      { pingIntervalMs: 5, pingMissLimit: 2 },
    )
    const ws = new EventEmitter() as EventEmitter & {
      readyState: number
      ping(): void
      terminate(): void
    }
    ws.readyState = 1
    ws.ping = vi.fn()
    ws.terminate = vi.fn(() => {
      ws.readyState = 3
      ws.emit('close')
    })
    const entry = {
      computerId: 1,
      instanceId: 'i',
      computerToken: 't',
      ws,
      session: {},
      fetch: {},
      concurrency: {},
      connectedAt: 0,
      lastSeenAt: 123,
      ready: true,
      missedPongs: 0,
      pingTimer: null,
    }
    const internals = registry as unknown as {
      entries: Map<number, unknown>
      startHeartbeat(entry: unknown): void
      removeEntry(computerId: number, entry: unknown): void
    }
    internals.entries.set(1, entry)
    ws.on('close', () => internals.removeEntry(1, entry))
    // 用假时钟确定性触发 3 个 5ms tick（2 次 miss 后 terminate），避免并发跑测时计时抖动。
    vi.useFakeTimers()
    try {
      internals.startHeartbeat(entry)
      await vi.advanceTimersByTimeAsync(20)
    } finally {
      vi.useRealTimers()
    }
    expect(ws.terminate).toHaveBeenCalled()
    expect(registry.isReachable(1)).toBe(false)
    expect(notePersistedEvidence).toHaveBeenCalled()
  })

  it('keeps the default dead-tunnel budget within 30s', () => {
    expect(TUNNEL_PING_INTERVAL_MS).toBe(10_000)
    expect(TUNNEL_PING_MISS_LIMIT).toBe(2)
    expect((TUNNEL_PING_MISS_LIMIT + 1) * TUNNEL_PING_INTERVAL_MS).toBeLessThanOrEqual(30_000)
  })
})
