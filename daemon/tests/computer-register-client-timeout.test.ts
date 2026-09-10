import { createServer } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { registerComputer } from '../src/computer/register-client'

const servers: ReturnType<typeof createServer>[] = []
const INSTANCE_ID = '11111111-1111-4111-8111-111111111111'
afterEach(async () =>
  Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r())))),
)
describe('registerComputer timeout and codes', () => {
  it('times out an unresponsive Server without an external abort', async () => {
    const server = createServer(() => {})
    servers.push(server)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const a = server.address()
    if (!a || typeof a === 'string') throw new Error()
    await expect(
      registerComputer(
        { computerId: 344656, serverUrl: `http://127.0.0.1:${a.port}` },
        9690,
        INSTANCE_ID,
        undefined,
        20,
      ),
    ).resolves.toMatchObject({ kind: 'transient' })
  })
  it('times out while reading an incomplete response body', async () => {
    const server = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json')
      res.write('{"ok":')
    })
    servers.push(server)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const a = server.address()
    if (!a || typeof a === 'string') throw new Error()
    await expect(
      registerComputer(
        { computerId: 344656, serverUrl: `http://127.0.0.1:${a.port}` },
        9690,
        INSTANCE_ID,
        undefined,
        20,
      ),
    ).resolves.toMatchObject({ kind: 'transient' })
  })

  it('classifies failed responses by business code instead of the specific status', async () => {
    let response = { status: 400, body: { code: 'EndpointUnreachable', message: 'no route' } }
    const server = createServer((_req, res) => {
      res.statusCode = response.status
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(response.body))
    })
    servers.push(server)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const a = server.address()
    if (!a || typeof a === 'string') throw new Error()
    const config = { computerId: 344656, serverUrl: `http://127.0.0.1:${a.port}` }
    await expect(registerComputer(config, 9690, INSTANCE_ID)).resolves.toMatchObject({
      kind: 'transient',
      code: 'EndpointUnreachable',
    })
    response = { status: 500, body: { code: 'ComputerNotFound', message: 'missing' } }
    await expect(registerComputer(config, 9690, INSTANCE_ID)).resolves.toMatchObject({
      kind: 'blocked',
      code: 'ComputerNotFound',
    })
  })

  it('treats a 2xx error-shaped body as an invalid success response', async () => {
    const server = createServer((_req, res) => {
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end('{"code":"ComputerDeleted","message":"gone"}')
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error()
    await expect(
      registerComputer(
        { computerId: 344656, serverUrl: `http://127.0.0.1:${address.port}` },
        9690,
        INSTANCE_ID,
      ),
    ).resolves.toMatchObject({
      kind: 'transient',
      status: 200,
      message: 'Malformed or mismatched register success response',
    })
  })

  it('preserves a structured failed response despite an incorrect Content-Type', async () => {
    const server = createServer((_req, res) => {
      res.statusCode = 404
      res.end('{"code":"ComputerDeleted","message":"gone"}')
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error()
    await expect(
      registerComputer(
        { computerId: 344656, serverUrl: `http://127.0.0.1:${address.port}` },
        9690,
        INSTANCE_ID,
      ),
    ).resolves.toMatchObject({ kind: 'deleted', code: 'ComputerDeleted' })
  })

  it('rejects a content type that merely starts with application/json', async () => {
    const server = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json-patch+json')
      res.end('{"ok":true,"computerId":"c"}')
    })
    servers.push(server)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const a = server.address()
    if (!a || typeof a === 'string') throw new Error()
    await expect(
      registerComputer(
        { computerId: 344656, serverUrl: `http://127.0.0.1:${a.port}` },
        9690,
        INSTANCE_ID,
      ),
    ).resolves.toMatchObject({ kind: 'transient' })
  })

  it('rejects JSON-shaped success with a non-JSON content type', async () => {
    const server = createServer((_req, res) => res.end('{"ok":true,"computerId":"c"}'))
    servers.push(server)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const a = server.address()
    if (!a || typeof a === 'string') throw new Error()
    await expect(
      registerComputer(
        { computerId: 344656, serverUrl: `http://127.0.0.1:${a.port}` },
        9690,
        INSTANCE_ID,
      ),
    ).resolves.toMatchObject({ kind: 'transient' })
  })
})
