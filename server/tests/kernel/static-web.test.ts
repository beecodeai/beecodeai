import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { openDatabase } from '../../src/db/database.js'
import { BeeCodeAIServer } from '../../src/server.js'
import { seedHumanSession } from '../fixtures/human-session.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const root = mkdtempSync(join(tmpdir(), 'beecodeai-static-web-'))
const webRoot = join(root, 'web')
const assetBytes = Buffer.from('console.log("static-exact-bytes")\n')
let server: BeeCodeAIServer
let base = ''
let target: TestDatabase
let humanToken = ''

afterEach(() => vi.unstubAllEnvs())

beforeAll(async () => {
  target = await createTestDatabase('static_web')
  mkdirSync(join(webRoot, 'assets'), { recursive: true })
  writeFileSync(
    join(webRoot, 'index.html'),
    '<!doctype html><html><body><main>BeeCodeAI Web</main></body></html>',
  )
  writeFileSync(join(webRoot, 'assets', 'index-a1B2c3D4.js'), assetBytes)
  writeFileSync(join(webRoot, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
  server = new BeeCodeAIServer({
    databaseUrl: target.appUrl,
    attachmentDir: join(root, 'attachments'),
    host: '127.0.0.1',
    port: 0,
    webRoot,
  })
  const address = await server.start()
  base = `http://127.0.0.1:${address.port}`
  const database = await openDatabase(target.appUrl)
  try {
    humanToken = await seedHumanSession(database, 'static-web')
  } finally {
    await database.close()
  }
})

afterAll(async () => {
  try {
    await server?.stop()
  } finally {
    try {
      await target?.drop()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
})

describe('Server Web static listener', () => {
  it('keeps API and method errors ahead of SPA fallback', async () => {
    const health = await fetch(`${base}/api/server/health`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/html' },
      body: '{}',
    })
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ service: 'beecodeai-server', ready: true })

    const unknownApi = await fetch(`${base}/api/does-not-exist`, {
      headers: { accept: 'text/html' },
    })
    expect(unknownApi.status).toBe(404)
    expect(unknownApi.headers.get('content-type')).toContain('application/json')

    const apiRoot = await fetch(`${base}/api`, { headers: { accept: 'text/html' } })
    expect(apiRoot.status).toBe(404)
    expect(apiRoot.headers.get('content-type')).toContain('application/json')

    const wrongHealthMethod = await fetch(`${base}/api/server/health`, {
      headers: { accept: 'text/html' },
    })
    expect(wrongHealthMethod.status).toBe(405)
    expect(wrongHealthMethod.headers.get('content-type')).toContain('application/json')

    const pagePost = await fetch(`${base}/tasks/1`, {
      method: 'POST',
      headers: { accept: 'text/html' },
    })
    expect(pagePost.status).toBe(404)
    expect(pagePost.headers.get('content-type')).toContain('application/json')
  })

  it('serves exact static files before falling back browser navigation to index', async () => {
    const home = await fetch(`${base}/`)
    expect(home.status).toBe(200)
    expect(await home.text()).toContain('BeeCodeAI Web')
    expect(home.headers.get('cache-control')).toBe('no-cache')

    const asset = await fetch(`${base}/assets/index-a1B2c3D4.js`)
    expect(asset.status).toBe(200)
    expect(Buffer.from(await asset.arrayBuffer())).toEqual(assetBytes)
    expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')

    const favicon = await fetch(`${base}/favicon.svg`)
    expect(favicon.status).toBe(200)
    expect(favicon.headers.get('cache-control')).toBe('no-cache')

    const deepLink = await fetch(`${base}/tasks/1`, { headers: { accept: 'text/html' } })
    expect(deepLink.status).toBe(200)
    expect(await deepLink.text()).toContain('BeeCodeAI Web')

    const missingAsset = await fetch(`${base}/assets/missing-a1B2c3D4.js`, {
      headers: { accept: 'text/html' },
    })
    expect(missingAsset.status).toBe(404)
    expect(missingAsset.headers.get('content-type')).toContain('application/json')
  })

  it('keeps WebSocket upgrade on the same listener', async () => {
    const ws = new WebSocket(`${base.replace('http:', 'ws:')}/api/ws/stream`, [
      'beecodeai.session',
      `beecodeai.token.${humanToken}`,
    ])
    const frame = new Promise<unknown>((resolve, reject) => {
      ws.once('open', () => ws.send(JSON.stringify({ type: 'ping' })))
      ws.once('message', (raw) => resolve(JSON.parse(raw.toString())))
      ws.once('error', reject)
    })
    await expect(frame).resolves.toEqual({ type: 'pong' })
    ws.close()
  })
})

it('rejects a configured Web root without index.html before listening', async () => {
  const invalidRoot = join(root, 'invalid-web')
  mkdirSync(invalidRoot)
  const invalid = new BeeCodeAIServer({
    databaseUrl: target.appUrl,
    host: '127.0.0.1',
    port: 0,
    webRoot: invalidRoot,
  })
  const outcome = await invalid.start().then(
    () => 'started' as const,
    (error: unknown) => error,
  )
  if (outcome === 'started') await invalid.stop()
  expect(outcome).toBeInstanceOf(Error)
  expect((outcome as Error).message).toContain('index.html')
})

it('serves an explicit environment Web root in acceptance', async () => {
  vi.stubEnv('BEECODEAI_SERVER_ENV', 'acceptance')
  vi.stubEnv('BEECODEAI_SERVER_WEB_ROOT', webRoot)
  const acceptanceServer = new BeeCodeAIServer({
    databaseUrl: target.appUrl,
    attachmentDir: join(root, 'acceptance-attachments'),
    host: '127.0.0.1',
    port: 0,
  })

  const address = await acceptanceServer.start()
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/`)
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('BeeCodeAI Web')
  } finally {
    await acceptanceServer.stop()
  }
})

it('keeps constructor Web root ahead of the environment root', async () => {
  vi.stubEnv('BEECODEAI_SERVER_ENV', 'acceptance')
  vi.stubEnv('BEECODEAI_SERVER_WEB_ROOT', join(root, 'missing-environment-web'))
  const configuredServer = new BeeCodeAIServer({
    databaseUrl: target.appUrl,
    attachmentDir: join(root, 'configured-attachments'),
    host: '127.0.0.1',
    port: 0,
    webRoot,
  })

  await expect(configuredServer.start()).resolves.toMatchObject({ port: expect.any(Number) })
  await configuredServer.stop()
})
