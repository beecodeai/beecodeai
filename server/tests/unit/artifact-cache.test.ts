import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ArtifactFetchError,
  ArtifactsUnavailableError,
  ensureArtifactFile,
} from '../../src/artifact-cache.js'

const BUILD_ID = '20261104095651-335490122e27'
const FILE = 'beecodeai-setup-windows-x64.exe'
const BODY = Buffer.from('fake-installer-bytes')

const tempDirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'artifact-cache-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  delete process.env.BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR
})

/** 假的 CDN：记录命中次数，可按需返回错误字节。 */
async function startCdn(body: Buffer = BODY, status = 200) {
  let hits = 0
  const server = createServer((_request, response) => {
    hits += 1
    if (status !== 200) {
      response.writeHead(status).end()
      return
    }
    response.writeHead(200, { 'content-length': String(body.length) }).end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return {
    base: `http://127.0.0.1:${address.port}`,
    hits: () => hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('ensureArtifactFile', () => {
  it('从远端拉一次并落盘，第二次不再请求', async () => {
    const cdn = await startCdn()
    const root = tempDir()
    const cache = tempDir()
    process.env.BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR = cache
    const sha256 = createHash('sha256').update(BODY).digest('hex')

    const path = await ensureArtifactFile(root, BUILD_ID, FILE, sha256, BODY.length, cdn.base)
    expect(path).toBe(join(cache, BUILD_ID, FILE))
    expect(readFileSync(path as string)).toEqual(BODY)
    expect(existsSync(`${path}.part`)).toBe(false)
    expect(cdn.hits()).toBe(1)

    await ensureArtifactFile(root, BUILD_ID, FILE, sha256, BODY.length, cdn.base)
    expect(cdn.hits()).toBe(1)
    await cdn.close()
  })

  it('sha256 不一致时报错且不留半文件', async () => {
    const cdn = await startCdn()
    const root = tempDir()
    const cache = tempDir()
    process.env.BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR = cache

    await expect(
      ensureArtifactFile(root, BUILD_ID, FILE, 'deadbeef', BODY.length, cdn.base),
    ).rejects.toBeInstanceOf(ArtifactFetchError)
    expect(existsSync(join(cache, BUILD_ID, FILE))).toBe(false)
    expect(existsSync(join(cache, BUILD_ID, `${FILE}.part`))).toBe(false)
    await cdn.close()
  })

  it('没有基址时拒绝远端拉取，且不发起请求', async () => {
    const cdn = await startCdn()
    const root = tempDir()
    const cache = tempDir()
    process.env.BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR = cache

    await expect(
      ensureArtifactFile(root, BUILD_ID, FILE, 'deadbeef', BODY.length, null),
    ).rejects.toBeInstanceOf(ArtifactsUnavailableError)
    expect(cdn.hits()).toBe(0)
    await cdn.close()
  })

  it('未配置缓存目录时不访问远端', async () => {
    const cdn = await startCdn()
    const root = tempDir()

    const path = await ensureArtifactFile(root, BUILD_ID, FILE, 'deadbeef', BODY.length, cdn.base)
    expect(path).toBeNull()
    expect(cdn.hits()).toBe(0)
    await cdn.close()
  })

  it('本机制品目录已有文件时直接用，不请求远端', async () => {
    const cdn = await startCdn()
    const root = tempDir()
    const cache = tempDir()
    process.env.BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR = cache
    const localDir = join(root, BUILD_ID)
    const { mkdirSync } = await import('node:fs')
    mkdirSync(localDir, { recursive: true })
    writeFileSync(join(localDir, FILE), BODY)

    const path = await ensureArtifactFile(root, BUILD_ID, FILE, 'ignored', BODY.length, cdn.base)
    expect(path).toBe(join(localDir, FILE))
    expect(cdn.hits()).toBe(0)
    await cdn.close()
  })
})
