import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { get as httpGet } from 'node:http'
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
const artifactsRoot = join(root, 'artifacts')
const artifactsBuildId = '20260917120000-0123456789ab'
const assetBytes = Buffer.from('console.log("static-exact-bytes")\n')
const setupDisplayName = `艺爪编程安装程序-${artifactsBuildId}.exe`
const packageBytes = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef])
// 清单里的 sha256/size 必须和盘上字节一致：/dl 首次解压会按它们校验，假值会被判成坏包。
let metadataBytes: Buffer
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
  mkdirSync(join(artifactsRoot, artifactsBuildId), { recursive: true })
  // 接入器在镜像里存 .zst，/dl 读出时必须解压回原始字节。
  const rawDaemon = join(artifactsRoot, artifactsBuildId, 'beecodeai-linux-x64.raw')
  writeFileSync(rawDaemon, packageBytes)
  const storedDaemon = join(artifactsRoot, artifactsBuildId, 'beecodeai-linux-x64.zst')
  execFileSync('zstd', ['-q', '-f', '-o', storedDaemon, rawDaemon])
  rmSync(rawDaemon, { force: true })
  writeFileSync(
    join(artifactsRoot, artifactsBuildId, 'beecodeai-setup-windows-x64.exe'),
    packageBytes,
  )
  const daemonStored = readFileSync(storedDaemon)
  metadataBytes = Buffer.from(
    `${JSON.stringify({
      schemaVersion: 2,
      buildId: artifactsBuildId,
      gitSha: '0'.repeat(40),
      createdAt: 1789000000000,
      files: [
        {
          kind: 'setup',
          platform: 'windows',
          arch: 'x64',
          file: 'beecodeai-setup-windows-x64.exe',
          displayName: setupDisplayName,
          format: 'exe',
          sha256: createHash('sha256').update(packageBytes).digest('hex'),
          size: packageBytes.length,
          storedFile: 'beecodeai-setup-windows-x64.exe',
          storedSize: packageBytes.length,
          storedSha256: createHash('sha256').update(packageBytes).digest('hex'),
        },
        {
          // 只在远端、盘上没有的制品：HEAD 仍要按清单回长度，下载时才去取。
          kind: 'app-server',
          platform: 'android',
          arch: 'arm64',
          file: 'beecodeai-app-android-server.apk',
          format: 'apk',
          sha256: 'a'.repeat(64),
          size: 225442676,
          storedFile: 'beecodeai-app-android-server.apk',
          storedSize: 225442676,
          storedSha256: 'a'.repeat(64),
        },
        {
          kind: 'daemon',
          platform: 'linux',
          arch: 'x64',
          file: 'beecodeai-linux-x64',
          format: 'raw',
          sha256: createHash('sha256').update(packageBytes).digest('hex'),
          size: packageBytes.length,
          storedFile: 'beecodeai-linux-x64.zst',
          storedSize: daemonStored.length,
          storedSha256: createHash('sha256').update(daemonStored).digest('hex'),
        },
      ],
    })}\n`,
  )
  writeFileSync(join(artifactsRoot, artifactsBuildId, 'metadata.json'), metadataBytes)
  writeFileSync(join(root, 'secret.txt'), 'top-secret-canary')
  // /dl 首次下载要把 .zst 解压成原件后落盘，所以必须有可写的制品缓存目录。
  process.env.BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR = join(root, 'artifacts-cache')
  mkdirSync(join(root, 'artifacts-cache'), { recursive: true })
  server = new BeeCodeAIServer({
    databaseUrl: target.appUrl,
    attachmentDir: join(root, 'attachments'),
    artifactsDir: artifactsRoot,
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
    delete process.env.BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR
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

    // 探针支持 GET，且不能落到 SPA 兜底。
    const healthGet = await fetch(`${base}/api/server/health`, { headers: { accept: 'text/html' } })
    expect(healthGet.status).toBe(200)
    expect(healthGet.headers.get('content-type')).toContain('application/json')

    const unknownApi = await fetch(`${base}/api/does-not-exist`, {
      headers: { accept: 'text/html' },
    })
    expect(unknownApi.status).toBe(404)
    expect(unknownApi.headers.get('content-type')).toContain('application/json')

    const apiRoot = await fetch(`${base}/api`, { headers: { accept: 'text/html' } })
    expect(apiRoot.status).toBe(404)
    expect(apiRoot.headers.get('content-type')).toContain('application/json')

    const wrongHealthMethod = await fetch(`${base}/api/server/health`, {
      method: 'PUT',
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

  it('serves artifacts under /dl before any SPA fallback', async () => {
    const metadata = await fetch(`${base}/dl/${artifactsBuildId}/metadata.json`)
    expect(metadata.status).toBe(200)
    expect(Buffer.from(await metadata.arrayBuffer())).toEqual(metadataBytes)
    expect(metadata.headers.get('content-type')).not.toContain('text/html')

    const archive = await fetch(`${base}/dl/${artifactsBuildId}/beecodeai-linux-x64`)
    expect(archive.status).toBe(200)
    expect(Buffer.from(await archive.arrayBuffer())).toEqual(packageBytes)
    // 没有 displayName 的旧制品保持原始文件名，不设 Content-Disposition。
    expect(archive.headers.get('content-disposition')).toBeNull()

    const setup = await fetch(`${base}/dl/${artifactsBuildId}/beecodeai-setup-windows-x64.exe`)
    expect(setup.status).toBe(200)
    expect(setup.headers.get('content-disposition')).toBe(
      "attachment; filename*=UTF-8''%E8%89%BA%E7%88%AA%E7%BC%96%E7%A8%8B%E5%AE%89%E8%A3%85%E7%A8%8B%E5%BA%8F-20260917120000-0123456789ab.exe",
    )

    const missing = await fetch(`${base}/dl/${artifactsBuildId}/missing.tar.gz`)
    expect(missing.status).toBe(404)
    expect(missing.headers.get('content-type')).toContain('application/json')

    const missingPage = await fetch(`${base}/dl/no-such-build/install`, {
      headers: { accept: 'text/html' },
    })
    expect(missingPage.status).toBe(404)
    expect(missingPage.headers.get('content-type')).toContain('application/json')

    const bare = await fetch(`${base}/dl`)
    expect(bare.status).toBe(404)
  })

  it('rejects artifact path traversal without reading outside the artifacts root', async () => {
    const url = new URL(base)
    const requestPath = (path: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const request = httpGet({ host: url.hostname, port: url.port, path }, (response) => {
          const chunks: Buffer[] = []
          response.on('data', (chunk: Buffer) => chunks.push(chunk))
          response.on('end', () =>
            resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString() }),
          )
        })
        request.on('error', reject)
      })

    for (const path of [
      '/dl/../secret.txt',
      '/dl/%2e%2e/secret.txt',
      `/dl/${artifactsBuildId}/../../secret.txt`,
      '/dl/..%2fsecret.txt',
    ]) {
      const response = await requestPath(path)
      expect(response.status, path).toBe(404)
      expect(response.body, path).not.toContain('top-secret-canary')
    }
  })

  it('serves HEAD from the manifest and Range from the extracted original', async () => {
    const url = `${base}/dl/${artifactsBuildId}/beecodeai-linux-x64`

    // 镜像里已有压缩件：HEAD 按清单回原件长度，不触发解压。
    const head = await fetch(url, { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.headers.get('content-length')).toBe(String(packageBytes.length))
    expect(head.headers.get('accept-ranges')).toBe('bytes')

    // 未缓存的远端制品：HEAD 也按清单回长度，不报 404。
    const remoteOnly = await fetch(
      `${base}/dl/${artifactsBuildId}/beecodeai-app-android-server.apk`,
      { method: 'HEAD' },
    )
    expect(remoteOnly.status).toBe(200)
    expect(remoteOnly.headers.get('content-length')).toBe('225442676')

    // Range 直接读已解压的原件，不从头解压。
    const ranged = await fetch(url, { headers: { range: 'bytes=2-5' } })
    expect(ranged.status).toBe(206)
    expect(Buffer.from(await ranged.arrayBuffer())).toEqual(packageBytes.subarray(2, 6))
    expect(ranged.headers.get('content-range')).toBe(`bytes 2-5/${packageBytes.length}`)

    // 第二次下载读缓存里的原件，字节完全一致。
    const again = await fetch(url)
    expect(again.status).toBe(200)
    expect(Buffer.from(await again.arrayBuffer())).toEqual(packageBytes)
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

it('injects the deployment title into /, /index.html and the SPA fallback', async () => {
  const titleRoot = join(root, 'web-v7')
  mkdirSync(join(titleRoot, 'assets'), { recursive: true })
  writeFileSync(
    join(titleRoot, 'index.html'),
    '<!doctype html><html><head><title>艺爪编程</title></head><body>BeeCodeAI Web</body></html>',
  )
  writeFileSync(join(titleRoot, 'assets', 'index-a1B2c3D4.js'), assetBytes)
  const deployedServer = new BeeCodeAIServer({
    databaseUrl: target.appUrl,
    attachmentDir: join(root, 'title-attachments'),
    artifactsDir: artifactsRoot,
    host: '127.0.0.1',
    port: 0,
    webRoot: titleRoot,
    deployment: 'v7',
  })
  const address = await deployedServer.start()
  const deployedBase = `http://127.0.0.1:${address.port}`
  try {
    const health = await fetch(`${deployedBase}/api/server/health`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    const healthBody = (await health.json()) as Record<string, unknown>
    expect(healthBody.deployment).toBe('v7')
    expect(healthBody).not.toHaveProperty('title')

    for (const path of ['/', '/index.html', '/tasks/1']) {
      const response = await fetch(`${deployedBase}${path}`, {
        headers: path === '/tasks/1' ? { accept: 'text/html' } : {},
      })
      expect(response.status, path).toBe(200)
      expect(await response.text(), path).toContain('<title>艺爪编程V7</title>')
      expect(response.headers.get('cache-control'), path).toBe('no-cache')
    }

    const asset = await fetch(`${deployedBase}/assets/index-a1B2c3D4.js`)
    expect(Buffer.from(await asset.arrayBuffer())).toEqual(assetBytes)
  } finally {
    await deployedServer.stop()
  }
})

it('serves artifacts from BEECODEAI_SERVER_ARTIFACTS_DIR without constructor config', async () => {
  vi.stubEnv('BEECODEAI_SERVER_ARTIFACTS_DIR', artifactsRoot)
  const envServer = new BeeCodeAIServer({
    databaseUrl: target.appUrl,
    attachmentDir: join(root, 'env-attachments'),
    host: '127.0.0.1',
    port: 0,
  })
  const address = await envServer.start()
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/dl/${artifactsBuildId}/metadata.json`,
    )
    expect(response.status).toBe(200)
    expect(Buffer.from(await response.arrayBuffer())).toEqual(metadataBytes)
  } finally {
    await envServer.stop()
  }
})

it('starts and returns 404 for /dl when the artifacts directory is missing', async () => {
  const missingServer = new BeeCodeAIServer({
    databaseUrl: target.appUrl,
    attachmentDir: join(root, 'missing-attachments'),
    artifactsDir: join(root, 'missing-artifacts'),
    host: '127.0.0.1',
    port: 0,
  })
  const address = await missingServer.start()
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/dl/${artifactsBuildId}/metadata.json`,
    )
    expect(response.status).toBe(404)
  } finally {
    await missingServer.stop()
  }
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
