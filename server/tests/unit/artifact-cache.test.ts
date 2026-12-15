import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ArtifactFetchError,
  ArtifactsCacheUnavailableError,
  ArtifactsUnavailableError,
  ensureArtifactFile,
  ensureArtifactOriginal,
} from '../../src/artifact-cache.js'

/** 新版签名按对象传参：测试里用这个薄包装保持调用点短。 */
const ensure = (
  artifactsRoot: string,
  buildId: string,
  storedFile: string,
  storedSha256: string,
  storedSize: number,
  baseUrl: string | null,
  options?: { stallTimeoutMs?: number },
) =>
  ensureArtifactFile({
    artifactsRoot,
    buildId,
    storedFile,
    storedSha256,
    storedSize,
    baseUrl,
    options,
  })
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

    const path = await ensure(root, BUILD_ID, FILE, sha256, BODY.length, cdn.base)
    expect(path).toBe(join(cache, BUILD_ID, FILE))
    expect(readFileSync(path as string)).toEqual(BODY)
    expect(existsSync(`${path}.part`)).toBe(false)
    expect(cdn.hits()).toBe(1)

    await ensure(root, BUILD_ID, FILE, sha256, BODY.length, cdn.base)
    expect(cdn.hits()).toBe(1)
    await cdn.close()
  })

  it('sha256 不一致时报错且不留半文件', async () => {
    const cdn = await startCdn()
    const root = tempDir()
    const cache = tempDir()
    process.env.BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR = cache

    await expect(
      ensure(root, BUILD_ID, FILE, 'deadbeef', BODY.length, cdn.base),
    ).rejects.toBeInstanceOf(ArtifactFetchError)
    expect(existsSync(join(cache, BUILD_ID, FILE))).toBe(false)
    expect(existsSync(join(cache, BUILD_ID, `${FILE}.part`))).toBe(false)
    await cdn.close()
  })

  it('慢速但持续有数据能下完：总时长超过停滞超时也不失败', async () => {
    const body = Buffer.alloc(8, 0x61)
    let sent = 0
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-length': String(body.length) })
      const timer = setInterval(() => {
        if (sent >= body.length) {
          clearInterval(timer)
          response.end()
          return
        }
        response.write(body.subarray(sent, sent + 1))
        sent += 1
      }, 60)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    const root = tempDir()
    const cache = tempDir()
    process.env.BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR = cache
    const sha256 = createHash('sha256').update(body).digest('hex')
    // 8 字节 × 60ms ≈ 480ms，超过 150ms 的停滞超时，但每块间隔都小于它。
    const path = await ensure(
      root,
      BUILD_ID,
      FILE,
      sha256,
      body.length,
      `http://127.0.0.1:${address.port}`,
      { stallTimeoutMs: 150 },
    )
    expect(readFileSync(path as string)).toEqual(body)
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('连续无数据超过停滞超时才失败', async () => {
    let release: (() => void) | null = null
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-length': String(BODY.length) })
      response.write(BODY.subarray(0, 1))
      release = () => response.end(BODY.subarray(1))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    const root = tempDir()
    const cache = tempDir()
    process.env.BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR = cache
    const sha256 = createHash('sha256').update(BODY).digest('hex')
    const started = Date.now()
    await expect(
      ensure(root, BUILD_ID, FILE, sha256, BODY.length, `http://127.0.0.1:${address.port}`, {
        stallTimeoutMs: 150,
      }),
    ).rejects.toBeInstanceOf(ArtifactFetchError)
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(existsSync(join(cache, BUILD_ID, FILE))).toBe(false)
    release?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('没有基址时拒绝远端拉取，且不发起请求', async () => {
    const cdn = await startCdn()
    const root = tempDir()
    const cache = tempDir()
    process.env.BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR = cache

    await expect(
      ensure(root, BUILD_ID, FILE, 'deadbeef', BODY.length, null),
    ).rejects.toBeInstanceOf(ArtifactsUnavailableError)
    expect(cdn.hits()).toBe(0)
    await cdn.close()
  })

  it('未配置缓存目录时按部署错误报错，不访问远端', async () => {
    const cdn = await startCdn()
    const root = tempDir()

    // 没有缓存目录就做不到「只解压一次」，退回边解压边发会把进程打爆，所以直接报错。
    await expect(
      ensure(root, BUILD_ID, FILE, 'deadbeef', BODY.length, cdn.base),
    ).rejects.toBeInstanceOf(ArtifactsCacheUnavailableError)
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

    const path = await ensure(root, BUILD_ID, FILE, 'ignored', BODY.length, cdn.base)
    expect(path).toBe(join(localDir, FILE))
    expect(cdn.hits()).toBe(0)
    await cdn.close()
  })
})
/** .zst 原件场景：制品目录里放压缩件，缓存目录为空。 */
function zstFixture() {
  const original = Buffer.from('original-artifact-bytes-'.repeat(200))
  const compressed = zstdCompressSync(original)
  const root = tempDir()
  const cache = tempDir()
  const storedFile = FILE + '.zst'
  mkdirSync(join(root, BUILD_ID), { recursive: true })
  writeFileSync(join(root, BUILD_ID, storedFile), compressed)
  process.env.BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR = cache
  const input = {
    artifactsRoot: root,
    buildId: BUILD_ID,
    file: FILE,
    storedFile,
    sha256: createHash('sha256').update(original).digest('hex'),
    size: original.length,
    storedSha256: createHash('sha256').update(compressed).digest('hex'),
    storedSize: compressed.length,
    baseUrl: null,
  }
  return { original, cache, input, storedFile }
}

describe('ensureArtifactOriginal', () => {
  it('首次解压落盘，再次调用直接复用同一份原件', async () => {
    const { original, cache, input } = zstFixture()

    const first = await ensureArtifactOriginal(input)
    expect(first).toBe(join(cache, BUILD_ID, FILE))
    expect(readFileSync(first)).toEqual(original)
    expect(readdirSync(join(cache, BUILD_ID))).toEqual([FILE])

    const second = await ensureArtifactOriginal(input)
    expect(second).toBe(first)
    expect(readdirSync(join(cache, BUILD_ID))).toEqual([FILE])
  })

  it('并发请求共用一次解压，不会各写一份', async () => {
    const { cache, input } = zstFixture()

    const paths = await Promise.all([
      ensureArtifactOriginal(input),
      ensureArtifactOriginal(input),
      ensureArtifactOriginal(input),
    ])

    expect(new Set(paths).size).toBe(1)
    expect(readdirSync(join(cache, BUILD_ID))).toEqual([FILE])
  })

  it('坏压缩件报错，且不留原件和半文件', async () => {
    const { cache, input } = zstFixture()
    const storedPath = join(input.artifactsRoot, BUILD_ID, input.storedFile)
    const corrupted = Buffer.from(readFileSync(storedPath))
    for (let i = 8; i < 16; i++) corrupted[i] = 0
    writeFileSync(storedPath, corrupted)

    await expect(ensureArtifactOriginal(input)).rejects.toBeInstanceOf(ArtifactFetchError)

    const buildDir = join(cache, BUILD_ID)
    const leftovers = existsSync(buildDir)
      ? readdirSync(buildDir).filter((name) => name !== input.storedFile)
      : []
    expect(leftovers).toEqual([])
    expect(existsSync(join(cache, BUILD_ID, FILE + '.part'))).toBe(false)
  })

  it('换版本时清掉旧版本目录，不动其他目录', async () => {
    const { cache, input } = zstFixture()
    await ensureArtifactOriginal(input)

    const oldDir = join(cache, BUILD_ID)
    const unrelated = join(cache, 'keep-me')
    mkdirSync(unrelated, { recursive: true })
    writeFileSync(join(unrelated, 'note.txt'), 'keep')
    writeFileSync(join(cache, 'README'), 'keep')

    const newBuild = '20261204095651-335490122e27'
    const newRoot = join(input.artifactsRoot, newBuild)
    mkdirSync(newRoot, { recursive: true })
    writeFileSync(
      join(newRoot, input.storedFile),
      readFileSync(join(input.artifactsRoot, BUILD_ID, input.storedFile)),
    )

    await ensureArtifactOriginal({ ...input, buildId: newBuild })

    expect(existsSync(oldDir)).toBe(false)
    expect(existsSync(unrelated)).toBe(true)
    expect(existsSync(join(cache, 'README'))).toBe(true)
  })

  it('旧版本目录删不掉时不影响这次下载', async () => {
    const { original, cache, input } = zstFixture()
    const stuck = join(cache, '20250101000000-aaaaaaaaaaaa')
    mkdirSync(stuck, { recursive: true })
    writeFileSync(join(stuck, 'old.bin'), 'old')
    // 只读目录里的条目删不掉：清理是尽力而为，不能因此让下载失败。
    chmodSync(stuck, 0o555)

    try {
      const path = await ensureArtifactOriginal(input)
      expect(readFileSync(path)).toEqual(original)
      expect(existsSync(stuck)).toBe(true)
    } finally {
      chmodSync(stuck, 0o755)
    }
  })

  it('未配置缓存目录时报部署错误', async () => {
    const { input } = zstFixture()
    delete process.env.BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR
    await expect(ensureArtifactOriginal(input)).rejects.toBeInstanceOf(
      ArtifactsCacheUnavailableError,
    )
  })
})
