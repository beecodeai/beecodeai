import { type APIRequestContext, expect, test } from '@playwright/test'
import { WebSocket } from 'ws'

const credentials = { account: 'human@example.test', password: 'password123' }

async function login(request: APIRequestContext, serverUrl: string) {
  const response = await request.post(`${serverUrl}/api/auth/login`, { data: credentials })
  expect(response.ok()).toBe(true)
  return (await response.json()) as { token: string }
}

async function openSocket(serverUrl: string, token?: string) {
  const url = new URL('/api/ws/stream', serverUrl)
  url.protocol = 'ws:'
  const socket = new WebSocket(
    url,
    token ? ['beecodeai.session', `beecodeai.token.${token}`] : [],
    { origin: serverUrl },
  )
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })
  return socket
}

async function ping(socket: WebSocket) {
  const pong = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('pong timeout')), 2_000)
    socket.once('message', (raw) => {
      if (JSON.parse(raw.toString()).type !== 'pong') return
      clearTimeout(timer)
      resolve()
    })
  })
  socket.send(JSON.stringify({ type: 'ping' }))
  await pong
}

test('fake Server enforces Session Bearer, WS subprotocols, and Session-scoped file access', async ({
  request,
}) => {
  const serverUrl = process.env.PLAYWRIGHT_SERVER_URL!
  await request.post(`${serverUrl}/__test/reset`)
  await request.post(`${serverUrl}/__test/task-session`)

  const anonymousHttp = await request.post(`${serverUrl}/api/computer/list`, { data: {} })
  expect(anonymousHttp.status()).toBe(401)
  await expect(openSocket(serverUrl)).rejects.toThrow()

  const sessionA = await login(request, serverUrl)
  const sessionB = await login(request, serverUrl)
  expect(sessionA.token).not.toBe(sessionB.token)

  const headersA = { Authorization: `Bearer ${sessionA.token}` }
  const headersB = { Authorization: `Bearer ${sessionB.token}` }
  const ref = 'mention://workfile/2/901.md'
  const accessA = await request.post(`${serverUrl}/api/file/createAccessUrl`, {
    headers: headersA,
    data: { ref },
  })
  const accessB = await request.post(`${serverUrl}/api/file/createAccessUrl`, {
    headers: headersB,
    data: { ref },
  })
  const pathA = ((await accessA.json()) as { accessPath: string }).accessPath
  const pathB = ((await accessB.json()) as { accessPath: string }).accessPath
  expect(pathA).not.toBe(pathB)
  expect((await request.get(`${serverUrl}/api/workfile/2/901.md`)).status()).toBe(401)
  expect((await request.get(new URL(pathA, serverUrl).toString())).status()).toBe(200)
  expect((await request.get(new URL(pathB, serverUrl).toString())).status()).toBe(200)

  const namedDownloadA = new URL(pathA, serverUrl)
  const accessTokenA = namedDownloadA.searchParams.get('accessToken')
  namedDownloadA.searchParams.set('name', 'renamed.md')
  namedDownloadA.searchParams.set('download', '1')
  expect(namedDownloadA.searchParams.get('accessToken')).toBe(accessTokenA)
  expect((await request.get(namedDownloadA.toString())).status()).toBe(200)

  const canonicalWithBearer = await request.get(`${serverUrl}/api/workfile/2/901.md`, {
    headers: headersA,
  })
  expect(canonicalWithBearer.status()).toBe(401)

  const wrongToken = new URL(pathA, serverUrl)
  wrongToken.searchParams.set('accessToken', 'fake-file-access-missing')
  expect((await request.get(wrongToken.toString())).status()).toBe(401)

  const mismatchedRef = new URL(pathA, serverUrl)
  mismatchedRef.pathname = '/api/workfile/2/902.png'
  expect((await request.get(mismatchedRef.toString())).status()).toBe(401)

  const socketA = await openSocket(serverUrl, sessionA.token)
  const socketB = await openSocket(serverUrl, sessionB.token)
  await Promise.all([ping(socketA), ping(socketB)])
  const socketAClosed = new Promise<void>((resolve) => socketA.once('close', () => resolve()))

  expect(
    (
      await request.post(`${serverUrl}/api/auth/logout`, {
        headers: headersA,
        data: {},
      })
    ).ok(),
  ).toBe(true)
  await socketAClosed
  expect(
    (await request.post(`${serverUrl}/api/auth/me`, { headers: headersA, data: {} })).status(),
  ).toBe(401)
  expect((await request.get(new URL(pathA, serverUrl).toString())).status()).toBe(401)

  expect(
    (await request.post(`${serverUrl}/api/auth/me`, { headers: headersB, data: {} })).ok(),
  ).toBe(true)
  expect((await request.get(new URL(pathB, serverUrl).toString())).status()).toBe(200)
  await ping(socketB)
  socketB.close()
})
