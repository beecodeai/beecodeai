import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import type { ClientIpMode } from '../../src/client-ip.js'
import type { ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import type { Router } from '../../src/router.js'
import type { HandlerCtx } from '../../src/rpc.js'

const servers: Server[] = []

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  )
})

const captureRouter = {
  audience: () => undefined,
  dispatch: async (ctx: HandlerCtx) => ({ sourceIp: ctx.sourceIp ?? null }),
} as unknown as Router

async function listen(
  clientIpMode: ClientIpMode,
  listenHost = '127.0.0.1',
  connectHost = listenHost,
): Promise<string> {
  const app = buildApp({ deps: {} as ServerDependencies, router: captureRouter })
  const server = createServer(toNodeHandler(app, {} as ServerDependencies, { clientIpMode }))
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, listenHost, resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing server address')
  const urlHost = connectHost.includes(':') ? `[${connectHost}]` : connectHost
  return `http://${urlHost}:${address.port}`
}

async function dispatchSourceIp(
  base: string,
  headers: Record<string, string>,
): Promise<string | null> {
  const response = await fetch(`${base}/api/test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: '{}',
  })
  expect(response.status).toBe(200)
  const body = (await response.json()) as { sourceIp: string | null }
  return body.sourceIp
}

describe('HTTP bridge source IP', () => {
  it('direct：只信 socket，伪造内部头与 XFF 均无效', async () => {
    const base = await listen('direct')
    expect(
      await dispatchSourceIp(base, {
        'x-beecodeai-client-ip': '6.6.6.6',
        'x-forwarded-for': '203.0.113.7',
      }),
    ).toBe('127.0.0.1')
  })

  it('internal-proxy：取 XFF 最左有效 IP，覆盖伪造内部头', async () => {
    const base = await listen('internal-proxy')
    expect(
      await dispatchSourceIp(base, {
        'x-beecodeai-client-ip': '6.6.6.6',
        'x-forwarded-for': '203.0.113.7, 10.0.0.1',
      }),
    ).toBe('203.0.113.7')
  })

  it('internal-proxy：保留 Tailscale 地址', async () => {
    const base = await listen('internal-proxy')
    expect(await dispatchSourceIp(base, { 'x-forwarded-for': '100.64.5.6' })).toBe('100.64.5.6')
  })

  it('internal-proxy：无 XFF 时回落到 socket，伪造内部头被覆盖', async () => {
    const base = await listen('internal-proxy')
    expect(await dispatchSourceIp(base, { 'x-beecodeai-client-ip': '6.6.6.6' })).toBe('127.0.0.1')
  })

  it('双栈监听 + IPv4 连接：::ffff: 归一为 IPv4', async () => {
    const base = await listen('direct', '::', '127.0.0.1')
    expect(await dispatchSourceIp(base, {})).toBe('127.0.0.1')
  })

  it('app-builder 从内部头透传到 HandlerCtx.sourceIp', async () => {
    const app = buildApp({ deps: {} as ServerDependencies, router: captureRouter })
    const response = await app.request('/api/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-beecodeai-client-ip': '203.0.113.9' },
      body: '{}',
    })
    expect(await response.json()).toEqual({ sourceIp: '203.0.113.9' })
  })
})
