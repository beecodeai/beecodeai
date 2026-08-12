import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { buildApp } from '../src/app-builder'
import { Router } from '../src/router'
import { RpcError } from '../src/rpc'
import { SessionRegistry } from '../src/session/registry'
import { DaemonTransport } from '../src/transport/daemon-transport'

const open: DaemonTransport[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map((transport) => transport.stop()))
})

function createTransport() {
  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  const router = new Router()
  router.register('test/success', async () => ({ ok: true }))
  router.register('test/failure', async () => {
    throw new RpcError('InvalidParams', 'bad input')
  })
  const app = buildApp({
    registry,
    router,
    pkg: { version: 'test-version', dependencies: { '@anthropic-ai/claude-agent-sdk': '^1.2.3' } },
  })
  const transport = new DaemonTransport({ host: '127.0.0.1', port: 0, app, registry })
  open.push(transport)
  return transport
}

describe('DaemonTransport', () => {
  it('logs the Daemon process identity when listening', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const transport = createTransport()
    const { port } = await transport.start()

    expect(consoleSpy).toHaveBeenCalledWith(`Daemon listening on http://127.0.0.1:${port}`)
    expect(consoleSpy).not.toHaveBeenCalledWith(expect.stringContaining('Agent daemon'))
    consoleSpy.mockRestore()
  })

  it('serves the existing status and RPC envelopes on an ephemeral listener', async () => {
    const transport = createTransport()
    const { port } = await transport.start()
    const status = await fetch(`http://127.0.0.1:${port}/api/status`, {
      headers: { 'X-Request-Id': 'status-request' },
    })
    expect(status.status).toBe(200)
    expect(status.headers.get('x-request-id')).toBe('status-request')
    expect(await status.json()).toEqual(
      expect.objectContaining({ status: 'ok', version: 'test-version', sdk_version: '1.2.3' }),
    )

    const success = await fetch(`http://127.0.0.1:${port}/api/test/success`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'success-request' },
      body: '{}',
    })
    expect(success.status).toBe(200)
    expect(success.headers.get('x-request-id')).toBe('success-request')
    expect(await success.json()).toEqual({ ok: true })

    const failure = await fetch(`http://127.0.0.1:${port}/api/test/failure`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'failure-request' },
      body: '{}',
    })
    expect(failure.status).toBe(400)
    expect(failure.headers.get('x-request-id')).toBe('failure-request')
    expect(await failure.json()).toEqual({ code: 'InvalidParams', message: 'bad input' })
  })

  it('hosts the stream websocket on the same listener and stops repeatedly', async () => {
    const transport = createTransport()
    const { port } = await transport.start()
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/stream`)
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', reject)
    })
    expect(ws.readyState).toBe(WebSocket.OPEN)

    const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()))
    await Promise.all([transport.stop(), transport.stop()])
    await transport.stop()
    await closed
    expect(ws.readyState).toBe(WebSocket.CLOSED)
  })
})
