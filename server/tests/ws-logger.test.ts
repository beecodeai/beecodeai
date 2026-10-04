import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  logWsAuthOut,
  logWsClose,
  logWsHandshakeOut,
  logWsRpc,
  logWsUpgradeIn,
  logWsUpgradeRejected,
} from '../src/ws-logger'

function capture(run: () => void): Record<string, unknown> {
  const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
  run()
  const line = String(spy.mock.calls[0]?.[0])
  spy.mockRestore()
  return JSON.parse(line) as Record<string, unknown>
}

describe('ws logger', () => {
  afterEach(() => vi.restoreAllMocks())

  it('logs upgrade in with requestId, clientIp and path', () => {
    expect(capture(() => logWsUpgradeIn('app-1', '100.64.0.2', '/api/ws/stream'))).toMatchObject({
      level: 'info',
      ws: 'upgrade in',
      requestId: 'app-1',
      clientIp: '100.64.0.2',
      path: '/api/ws/stream',
    })
  })

  it('logs protocol rejection without any token field', () => {
    const line = capture(() => logWsUpgradeRejected(null, null, 'protocol'))
    expect(line).toMatchObject({
      ws: 'upgrade rejected',
      result: 401,
      reason: 'protocol',
      requestId: null,
    })
    expect(JSON.stringify(line)).not.toContain('token')
  })

  it('logs auth out with ids on success', () => {
    expect(
      capture(() => logWsAuthOut('app-1', 'ok', 5, { userId: 1, authSessionId: 2 })),
    ).toMatchObject({
      ws: 'auth out',
      result: 'ok',
      durationMs: 5,
      userId: 1,
      authSessionId: 2,
    })
  })

  it('logs handshake out and close', () => {
    expect(capture(() => logWsHandshakeOut('app-1', 101, 7))).toMatchObject({
      ws: 'handshake out',
      result: 101,
      durationMs: 7,
    })
    expect(capture(() => logWsClose('app-1', 1000, 'bye', 42, 9))).toMatchObject({
      ws: 'close',
      code: 1000,
      reason: 'bye',
      durationMs: 42,
      userId: 9,
    })
  })

  it('logs rpc with the connection requestId', () => {
    expect(
      capture(() => logWsRpc('rpc-1', 'app-1', 'subscribe', 335153, 'ok', 3)),
    ).toMatchObject({
      ws: 'rpc',
      requestId: 'rpc-1',
      connectionRequestId: 'app-1',
      type: 'subscribe',
      targetId: 335153,
      result: 'ok',
      durationMs: 3,
    })
  })
})
