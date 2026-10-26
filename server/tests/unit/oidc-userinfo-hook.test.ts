import { createServer } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { onUserinfoResponse } from '../../src/oidc/userinfo-hook.js'

const servers: Array<ReturnType<typeof createServer>> = []

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections()
          server.close(() => resolve())
        }),
    ),
  )
})

async function serve(
  handler: (res: import('node:http').ServerResponse) => void,
): Promise<{ url: string; hits: number[] }> {
  const hits: number[] = []
  const server = createServer((_req, res) => {
    onUserinfoResponse(res, (userId) => hits.push(userId))
    handler(res)
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  return { url: `http://127.0.0.1:${address.port}`, hits }
}

describe('onUserinfoResponse', () => {
  it('200 + 数字 sub 触发一次，body 原样透传', async () => {
    const { url, hits } = await serve((res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"sub":"')
      res.end('7","preferred_username":"u"}')
    })
    const body = await (await fetch(url)).text()
    expect(body).toBe('{"sub":"7","preferred_username":"u"}')
    expect(hits).toEqual([7])
  })

  it('401 不触发，body 原样透传', async () => {
    const { url, hits } = await serve((res) => {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end('{"error":"invalid_token"}')
    })
    const response = await fetch(url)
    expect(response.status).toBe(401)
    expect(await response.text()).toBe('{"error":"invalid_token"}')
    expect(hits).toEqual([])
  })

  it('200 非 JSON / 非数字 sub 不触发', async () => {
    const plain = await serve((res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('not json')
    })
    await fetch(plain.url)
    expect(plain.hits).toEqual([])

    const bad = await serve((res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"sub":"abc"}')
    })
    await fetch(bad.url)
    expect(bad.hits).toEqual([])
  })
})
