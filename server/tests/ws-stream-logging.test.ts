import { createServer } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import type { ServerDependencies } from '../src/dependencies'
import { createStreamUpgradeHandler } from '../src/ws-stream'
import { attachUpgradeDispatcher } from '../src/ws-upgrade'

function makeDeps(): ServerDependencies {
  return {
    humanAuth: {
      authenticateHumanToken: async (token: string) => {
        if (token !== 'test-token') throw new Error('bad token')
        return { userId: 7, authSessionId: 42 }
      },
    },
    humanSessionRevocations: { subscribe: () => () => {} },
    accessChanges: { subscribe: () => () => {} },
    globalEvents: { subscribe: () => () => {} },
  } as unknown as ServerDependencies
}

describe('ws stream logging integration', () => {
  it('does not leak rejections when session responses fail to send', async () => {
    const rejections: unknown[] = []
    const onRejection = (reason: unknown) => {
      rejections.push(reason)
    }
    process.on('unhandledRejection', onRejection)
    const handler = createStreamUpgradeHandler(makeDeps(), {
      // 模拟 socket 已断：所有会话响应发送都 reject。
      send: async () => {
        throw new Error('socket gone')
      },
    })
    const server = createServer()
    attachUpgradeDispatcher(server, { '/api/ws/stream': handler.handleUpgrade })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0
    const client = new WebSocket(`ws://127.0.0.1:${port}/api/ws/stream`, [
      'beecodeai.session',
      'beecodeai.token.test-token',
    ])
    try {
      await new Promise<void>((resolve, reject) => {
        client.once('open', () => resolve())
        client.once('error', reject)
      })
      client.send(JSON.stringify({ type: 'ping' }))
      client.send(JSON.stringify({ type: 'unsubscribe', requestId: 'rpc-1', sessionId: 1 }))
      client.send(JSON.stringify({ type: 'unsubscribe-task', requestId: 'rpc-2', taskId: 1 }))
      await new Promise((resolve) => setTimeout(resolve, 150))
      // ping / unsubscribe / unsubscribe-task 三处发送都失败，但都被就地收口，连接不因 rejection 断开。
      expect(rejections).toEqual([])
      expect(client.readyState).toBe(WebSocket.OPEN)
    } finally {
      process.off('unhandledRejection', onRejection)
      client.close()
      await new Promise<void>((resolve) => client.once('close', () => resolve()))
      await handler.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  afterEach(() => vi.restoreAllMocks())

  it('logs upgrade/auth/handshake/rpc/close with requestId and never logs the token', async () => {
    const logs: Record<string, unknown>[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((line) => {
      try {
        logs.push(JSON.parse(String(line)) as Record<string, unknown>)
      } catch {
        // ignore non-JSON output
      }
    })
    const handler = createStreamUpgradeHandler(makeDeps())
    const server = createServer()
    attachUpgradeDispatcher(server, { '/api/ws/stream': handler.handleUpgrade })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0
    const client = new WebSocket(`ws://127.0.0.1:${port}/api/ws/stream?requestId=app-test`, [
      'beecodeai.session',
      'beecodeai.token.test-token',
    ])
    await new Promise<void>((resolve, reject) => {
      client.once('open', () => resolve())
      client.once('error', reject)
    })
    client.send(JSON.stringify({ type: 'unsubscribe', requestId: 'rpc-1', sessionId: 1 }))
    await new Promise((r) => setTimeout(r, 50))
    client.close()
    await new Promise<void>((resolve) => client.once('close', () => resolve()))
    await handler.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    spy.mockRestore()

    const events = logs.map((l) => l.ws)
    expect(events).toContain('upgrade in')
    expect(events).toContain('auth out')
    expect(events).toContain('handshake out')
    expect(events).toContain('rpc')
    expect(events).toContain('close')
    expect(JSON.stringify(logs)).not.toContain('test-token')
    const upgradeIn = logs.find((l) => l.ws === 'upgrade in')
    expect(upgradeIn).toMatchObject({ requestId: 'app-test' })
    const rpc = logs.find((l) => l.ws === 'rpc')
    expect(rpc).toMatchObject({ requestId: 'rpc-1', connectionRequestId: 'app-test' })
  })
})
