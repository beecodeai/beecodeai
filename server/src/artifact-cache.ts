import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createWriteStream, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * 制品文件的本地缓存与远端拉取。
 *
 * 主机版 APK 只带 `metadata.json`（见 deploy/android-runtime/build.mjs），没有二进制；
 * 用户下载 /dl/<buildId>/<文件> 时，这里按需从 CDN 拉一次、校验 sha256、原子落盘，之后从本机发。
 *
 * 只服务「当前 buildId + metadata 登记的文件」：调用方（app-builder 的 /dl）先做白名单，
 * 这里再做一次兜底，避免缓存被任意路径填充。
 */

/** 需要远端拉取但没有基址（这台 server 没有云端上报数据）时抛这个错误，路由据此返回 503。 */
export class ArtifactsUnavailableError extends Error {
  constructor() {
    super('artifacts base url is not configured')
    this.name = 'ArtifactsUnavailableError'
  }
}

/** 单次下载的最短预算；按 512KB/s 的保守吞吐给上界，慢网下也不至于无界等待。 */
const MIN_DOWNLOAD_TIMEOUT_MS = 60_000
const CONSERVATIVE_BYTES_PER_SEC = 512 * 1024

/** 缓存目录；未配置时远端整条链路关闭（自建服务器镜像自带制品，不需要）。 */
export function resolveArtifactsCacheDir(): string | null {
  const value = process.env.BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR?.trim()
  return value ? value : null
}

/** 同一次运行内，同一个文件只下载一次。 */
const inflight = new Map<string, Promise<string>>()
/** 每个「缓存目录 + buildId」只清一次旧目录/残留 .part（键必须含目录，换目录要重新准备）。 */
const preparedBuilds = new Set<string>()

export class ArtifactFetchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ArtifactFetchError'
  }
}

function downloadTimeoutMs(size: number): number {
  return Math.max(MIN_DOWNLOAD_TIMEOUT_MS, Math.ceil(size / CONSERVATIVE_BYTES_PER_SEC) * 1000)
}

/** 清掉其他 buildId 的目录与本次 build 的残留 .part；只留当前版本。 */
function prepareCacheBuild(cacheDir: string, buildId: string): void {
  // 目录创建是幂等的，每次调用都做；清理旧版本只做一次。
  mkdirSync(join(cacheDir, buildId), { recursive: true })
  const key = `${cacheDir}|${buildId}`
  if (preparedBuilds.has(key)) return
  for (const entry of readdirSync(cacheDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === buildId) continue
    rmSync(join(cacheDir, entry.name), { recursive: true, force: true })
  }
  for (const entry of readdirSync(join(cacheDir, buildId))) {
    if (entry.endsWith('.part')) rmSync(join(cacheDir, buildId, entry), { force: true })
  }
  preparedBuilds.add(key)
}

async function download(
  cacheDir: string,
  buildId: string,
  file: string,
  expectedSha256: string,
  size: number,
  baseUrl: string,
): Promise<string> {
  const dir = join(cacheDir, buildId)
  const target = join(dir, file)
  const part = target + '.part'
  const url = `${baseUrl}/${buildId}/${encodeURIComponent(file)}`
  const response = await fetch(url, { signal: AbortSignal.timeout(downloadTimeoutMs(size)) })
  if (!response.ok || !response.body) {
    throw new ArtifactFetchError(`下载失败（HTTP ${response.status}）：${file}`)
  }
  const hash = createHash('sha256')
  // 流式落盘：安装包上百 MB，不能整个读进内存（主机版跑在手机上）。
  const out = createWriteStream(part)
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      hash.update(chunk)
      if (!out.write(chunk)) await once(out, 'drain')
    }
    await new Promise<void>((resolve, reject) => {
      out.end(() => resolve())
      out.on('error', reject)
    })
    const actual = hash.digest('hex')
    if (actual !== expectedSha256) {
      throw new ArtifactFetchError(`sha256 校验失败：${file}`)
    }
    if (statSync(part).size !== size) {
      throw new ArtifactFetchError(`大小不一致：${file}`)
    }
    // 先写 .part 再 rename：中途失败不会留下看起来可用的半文件。
    await rename(part, target)
    return target
  } catch (error) {
    out.destroy()
    await rm(part, { force: true })
    throw error
  }
}

/**
 * 取到本地可读的制品文件：本机制品目录 → 缓存 → 远端拉取。
 * 返回 null 表示拿不到（未配置缓存、文件未登记、或下载失败）。
 */
export async function ensureArtifactFile(
  artifactsRoot: string,
  buildId: string,
  file: string,
  expectedSha256: string,
  size: number,
  baseUrl: string | null,
): Promise<string | null> {
  const local = join(artifactsRoot, buildId, file)
  if (existsSync(local)) return local
  const cacheDir = resolveArtifactsCacheDir()
  if (!cacheDir) return null
  const cached = join(cacheDir, buildId, file)
  if (existsSync(cached)) return cached
  // 本机/缓存都没有，才需要云端基址；没有上报数据就不给用云端制品。
  if (baseUrl === null) throw new ArtifactsUnavailableError()
  prepareCacheBuild(cacheDir, buildId)
  const key = `${buildId}/${file}`
  const existing = inflight.get(key)
  if (existing) return existing
  const task = download(cacheDir, buildId, file, expectedSha256, size, baseUrl)
  inflight.set(key, task)
  try {
    return await task
  } finally {
    inflight.delete(key)
  }
}
