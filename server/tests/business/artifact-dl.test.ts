import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { createRouter } from '../../src/router-setup.js'

/**
 * /dl 的远端回落白名单：只服务「当前 buildId + metadata 登记的文件」，
 * 其它路径一律 404 且不发起远端请求；HEAD 不触发下载。
 */

const BUILD_ID = '20261104095651-335490122e27'
const FILE = 'beecodeai-setup-windows-x64.exe'
const BODY = Buffer.from('installer-bytes')

let root: string
let cache: string
let hits = 0
let cdn: ReturnType<typeof createServer>

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'dl-root-'))
  cache = mkdtempSync(join(tmpdir(), 'dl-cache-'))
  const dir = join(root, BUILD_ID)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'metadata.json'),
    JSON.stringify(
      {
        schemaVersion: 2,
        buildId: BUILD_ID,
        gitSha: 'a'.repeat(40),
        createdAt: 1,
        files: [
          {
            file: FILE,
            kind: 'setup',
            platform: 'windows',
            arch: 'x64',
            format: 'exe',
            sha256: createHash('sha256').update(BODY).digest('hex'),
            size: BODY.length,
            storedFile: FILE,
            storedSize: BODY.length,
            storedSha256: createHash('sha256').update(BODY).digest('hex'),
          },
        ],
      },
      null,
      2,
    ),
  )
  hits = 0
  cdn = createServer((request, response) => {
    hits += 1
    if (request.url !== `/${BUILD_ID}/${FILE}`) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { 'content-length': String(BODY.length) }).end(BODY)
  })
  await new Promise<void>((resolve) => cdn.listen(0, '127.0.0.1', resolve))
  const address = cdn.address()
  if (!address || typeof address === 'string') throw new Error('cdn address')
  vi.stubEnv('BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR', cache)
  // 本地测试用 env 覆盖基址；生产只认云端下发的 manifest。
  vi.stubEnv('BEECODEAI_SERVER_ARTIFACTS_BASE_URL', `http://127.0.0.1:${address.port}`)
})

afterEach(async () => {
  await new Promise<void>((resolve) => cdn.close(() => resolve()))
  rmSync(root, { recursive: true, force: true })
  rmSync(cache, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

/** 只给 /dl 读取云端基址用的最小 db 替身（有/没有暂存两种）。 */
function depsWithManifest(body: unknown | null) {
  return {
    db: {
      orm: {
        select: () => ({
          from: () => ({
            where: () => ({
              limit: async () => (body === null ? [] : [{ body }]),
            }),
          }),
        }),
      },
    },
  } as never
}

function app(deps: never = depsWithManifest(null) as never) {
  return buildApp({ deps, router: createRouter(), artifactsRoot: root })
}

describe('/dl 远端回落', () => {
  it('本机没有时从 CDN 拉一次并返回文件', async () => {
    const response = await app().request(`/dl/${BUILD_ID}/${FILE}`)
    expect(response.status).toBe(200)
    expect(Buffer.from(await response.arrayBuffer())).toEqual(BODY)
    expect(hits).toBe(1)

    const again = await app().request(`/dl/${BUILD_ID}/${FILE}`)
    expect(again.status).toBe(200)
    expect(hits).toBe(1)
  })

  it('只有缺地址的实际下载才等待首次上报，随后在原请求中取文件', async () => {
    const base = process.env.BEECODEAI_SERVER_ARTIFACTS_BASE_URL
    vi.stubEnv('BEECODEAI_SERVER_ARTIFACTS_BASE_URL', '')
    const manifest: { artifactsBaseUrl: string | null } = { artifactsBaseUrl: null }
    const ensureFirstReport = vi.fn(async () => {
      manifest.artifactsBaseUrl = base ?? null
    })
    const server = buildApp({
      deps: depsWithManifest(manifest),
      router: createRouter(),
      artifactsRoot: root,
      ensureFirstReport,
    })
    const path = `/dl/${BUILD_ID}/${FILE}`
    await server.request(path, { method: 'HEAD' })
    expect(ensureFirstReport).not.toHaveBeenCalled()
    expect(Buffer.from(await (await server.request(path)).arrayBuffer())).toEqual(BODY)
    manifest.artifactsBaseUrl = null
    expect((await server.request(path)).status).toBe(200)
    expect(ensureFirstReport).toHaveBeenCalledTimes(1)
    expect(hits).toBe(1)
  })

  it('没有云端基址时 503 且不请求远端', async () => {
    vi.stubEnv('BEECODEAI_SERVER_ARTIFACTS_BASE_URL', '')
    const response = await app(depsWithManifest(null)).request(`/dl/${BUILD_ID}/${FILE}`)
    expect(response.status).toBe(503)
    expect((await response.json()) as { code: string }).toMatchObject({
      code: 'ArtifactsUnavailable',
    })
    expect(hits).toBe(0)
  })

  it('云端暂存的 artifactsBaseUrl 可以拉取制品', async () => {
    const base = process.env.BEECODEAI_SERVER_ARTIFACTS_BASE_URL
    vi.stubEnv('BEECODEAI_SERVER_ARTIFACTS_BASE_URL', '')
    const response = await app(depsWithManifest({ engines: [], artifactsBaseUrl: base })).request(
      `/dl/${BUILD_ID}/${FILE}`,
    )
    expect(response.status).toBe(200)
    expect(Buffer.from(await response.arrayBuffer())).toEqual(BODY)
    expect(hits).toBe(1)
  })

  it('非当前 buildId 一律 404 且不请求远端', async () => {
    const response = await app().request(`/dl/20260101000000-0123456789ab/${FILE}`)
    expect(response.status).toBe(404)
    expect(hits).toBe(0)
  })

  it('metadata 未登记的文件 404 且不请求远端', async () => {
    const response = await app().request(`/dl/${BUILD_ID}/beecodeai-linux-x64`)
    expect(response.status).toBe(404)
    expect(hits).toBe(0)
  })

  it('未缓存时 HEAD 也按清单返回 200 与长度，且不触发下载', async () => {
    const response = await app().request(`/dl/${BUILD_ID}/${FILE}`, { method: 'HEAD' })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-length')).toBe(String(BODY.length))
    expect(hits).toBe(0)
  })

  it('已缓存的文件 HEAD 返回 200 与长度', async () => {
    const first = await app().request(`/dl/${BUILD_ID}/${FILE}`)
    expect(first.status).toBe(200)
    const response = await app().request(`/dl/${BUILD_ID}/${FILE}`, { method: 'HEAD' })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-length')).toBe(String(BODY.length))
    expect(hits).toBe(1)
  })
})
