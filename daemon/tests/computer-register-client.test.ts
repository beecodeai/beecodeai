import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { registerComputer } from '../src/computer/register-client'

const servers: ReturnType<typeof createServer>[] = []
afterEach(async () =>
  Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r())))),
)
async function server(handler: Parameters<typeof createServer>[0]) {
  const s = createServer(handler)
  servers.push(s)
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  const a = s.address()
  if (!a || typeof a === 'string') throw new Error()
  return `http://127.0.0.1:${a.port}`
}
const config = {
  computerId: 356799,
  serverUrl: '',
  computerToken: '356799.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
} as const
const instanceId = 'instance-current'

function nonLoopbackIpv4(): string {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) return address.address
    }
  }
  throw new Error('A non-loopback IPv4 address is required for this test')
}

describe('registerComputer', () => {
  it('reports the kernel-selected source address instead of Bun node:http socket metadata', async () => {
    const host = nonLoopbackIpv4()
    let seen: unknown
    const s = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        seen = JSON.parse(body)
        res.setHeader('content-type', 'application/json')
        res.end('{"ok":true,"computerId":356799}')
      })
    })
    servers.push(s)
    await new Promise<void>((resolve) => s.listen(0, host, resolve))
    const address = s.address()
    if (!address || typeof address === 'string') throw new Error('Server has no TCP address')

    await expect(
      registerComputer(
        { ...config, serverUrl: `http://${host}:${address.port}` },
        9690,
        instanceId,
        AbortSignal.timeout(1000),
      ),
    ).resolves.toEqual({
      kind: 'success',
      computerId: 356799,
      daemonUrl: `http://${host}:9690`,
    })
    expect(seen).toEqual({
      computerId: 356799,
      instanceId,
      daemonUrl: `http://${host}:9690`,
      platform: process.platform,
      arch: process.arch,
    })
  })
  it('sends only the approved body and accepts strict success', async () => {
    let seen: unknown
    const url = await server((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        seen = {
          url: req.url,
          method: req.method,
          authorization: req.headers.authorization,
          body: JSON.parse(body),
        }
        res.setHeader('content-type', 'application/json')
        res.end('{"ok":true,"computerId":356799,"futureExtension":true}')
      })
    })
    await expect(
      registerComputer(
        { ...config, serverUrl: url.replace('127.0.0.1', 'localhost') },
        9690,
        instanceId,
        AbortSignal.timeout(1000),
      ),
    ).resolves.toEqual({
      kind: 'success',
      computerId: 356799,
      daemonUrl: 'http://127.0.0.1:9690',
    })
    expect(seen).toEqual({
      url: '/api/daemon/computer/register',
      method: 'POST',
      authorization: 'Computer 356799.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      body: {
        computerId: 356799,
        instanceId,
        daemonUrl: 'http://127.0.0.1:9690',
        platform: process.platform,
        arch: process.arch,
      },
    })
  })
  it('classifies only structured errors and does not follow redirects', async () => {
    const deleted = await server((_req, res) => {
      res.statusCode = 404
      res.setHeader('content-type', 'application/json')
      res.end('{"code":"ComputerDeleted","message":"gone"}')
    })
    await expect(
      registerComputer(
        { ...config, serverUrl: deleted },
        9690,
        instanceId,
        AbortSignal.timeout(1000),
      ),
    ).resolves.toMatchObject({ kind: 'deleted' })
    const unknown = await server((_req, res) => {
      res.statusCode = 404
      res.end('ComputerDeleted')
    })
    await expect(
      registerComputer(
        { ...config, serverUrl: unknown },
        9690,
        instanceId,
        AbortSignal.timeout(1000),
      ),
    ).resolves.toMatchObject({ kind: 'transient', status: 404 })
    const redirect = await server((_req, res) => {
      res.statusCode = 302
      res.setHeader('location', 'https://example.com')
      res.end()
    })
    await expect(
      registerComputer(
        { ...config, serverUrl: redirect },
        9690,
        instanceId,
        AbortSignal.timeout(1000),
      ),
    ).resolves.toMatchObject({ kind: 'transient', status: 302 })
  })
  it('treats endpoint unreachable and malformed success correctly', async () => {
    const endpoint = await server((_req, res) => {
      res.statusCode = 503
      res.setHeader('content-type', 'application/json')
      res.end('{"code":"EndpointUnreachable","message":"no route"}')
    })
    await expect(
      registerComputer(
        { ...config, serverUrl: endpoint },
        9690,
        instanceId,
        AbortSignal.timeout(1000),
      ),
    ).resolves.toMatchObject({ kind: 'transient', code: 'EndpointUnreachable' })
    const malformed = await server((_req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end('{"ok":true,"computerId":999999}')
    })
    await expect(
      registerComputer(
        { ...config, serverUrl: malformed },
        9690,
        instanceId,
        AbortSignal.timeout(1000),
      ),
    ).resolves.toMatchObject({ kind: 'transient' })
  })

  it('retries a concurrent registration write conflict', async () => {
    const endpoint = await server((_req, res) => {
      res.statusCode = 409
      res.setHeader('content-type', 'application/json')
      res.end(
        '{"code":"DaemonRegistrationConflict","message":"registration changed while checking"}',
      )
    })

    await expect(
      registerComputer(
        { ...config, serverUrl: endpoint },
        9690,
        instanceId,
        AbortSignal.timeout(1000),
      ),
    ).resolves.toMatchObject({ kind: 'transient', code: 'DaemonRegistrationConflict' })
  })

  it('treats a confirmed healthy incumbent as terminal superseded', async () => {
    const endpoint = await server((_req, res) => {
      res.statusCode = 409
      res.setHeader('content-type', 'application/json')
      res.end('{"code":"DaemonInstanceSuperseded","message":"another instance is current"}')
    })

    await expect(
      registerComputer(
        { ...config, serverUrl: endpoint },
        9690,
        instanceId,
        AbortSignal.timeout(1000),
      ),
    ).resolves.toMatchObject({ kind: 'superseded', code: 'DaemonInstanceSuperseded' })
  })
})
