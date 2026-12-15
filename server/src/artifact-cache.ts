import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { createZstdDecompress } from 'node:zlib'
import { isCanonicalBuildId } from './build-id-format.js'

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

/**
 * 没有配置制品缓存目录：这是部署错误。
 * 不能退回「边解压边发」——那样每次请求都解压一遍，并发下载会把进程打爆。
 * 直接报错，让部署方去补目录。
 */
export class ArtifactsCacheUnavailableError extends Error {
  constructor() {
    super('artifacts cache dir is not configured')
    this.name = 'ArtifactsCacheUnavailableError'
  }
}

/**
 * 远端拉取的停滞超时：连续这么久收不到数据才失败，不设整体超时。
 * 慢速 CDN（如 256 KiB/s）拉 109 MiB 要 7 分钟以上；按整体预算会在半途失败，
 * 而「慢但活着」不该判失败——和接入器侧的下载语义保持一致。
 */
export const ARTIFACT_STALL_TIMEOUT_MS = 60_000

/** 缓存目录；未配置时按部署错误处理（见 ArtifactsCacheUnavailableError）。 */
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

/**
 * 磁盘满的用户提示：ENOSPC/EDQUOT 说明是空间问题，不是网络或包坏了。
 * 远端写入、建版本目录、解压写入三条路径都要走这里，否则用户只看到「下载失败」。
 */
function diskSpaceError(error: unknown): ArtifactFetchError | null {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'ENOSPC' || code === 'EDQUOT') return new ArtifactFetchError('服务器磁盘空间不足')
  return null
}

export interface ArtifactDownloadOptions {
  /** 停滞超时（毫秒），测试用小值；生产用默认值。 */
  stallTimeoutMs?: number
}

/**
 * 清掉其他 buildId 的目录与本次 build 的残留 .part；只留当前版本。
 * 只删符合版本号命名的子目录：缓存根可能和别的数据放在一起，不能递归删无关目录。
 */
function prepareCacheBuild(cacheDir: string, buildId: string): void {
  // 目录创建是幂等的，每次调用都做；清理旧版本只做一次。
  try {
    mkdirSync(join(cacheDir, buildId), { recursive: true })
  } catch (error) {
    throw diskSpaceError(error) ?? error
  }
  const key = `${cacheDir}|${buildId}`
  if (preparedBuilds.has(key)) return
  for (const entry of readdirSync(cacheDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === buildId) continue
    if (!isCanonicalBuildId(entry.name)) continue
    // 清旧版本是尽力而为：盘上若有别的属主的旧目录删不掉，不能让这次下载失败。
    try {
      rmSync(join(cacheDir, entry.name), { recursive: true, force: true })
    } catch {
      // 下次用到新版本时还会再试；这里只影响磁盘占用，不影响本次发送。
    }
  }
  for (const entry of readdirSync(join(cacheDir, buildId))) {
    if (entry.endsWith('.part')) rmSync(join(cacheDir, buildId, entry), { force: true })
  }
  preparedBuilds.add(key)
}

async function download(
  cacheDir: string,
  buildId: string,
  storedFile: string,
  expectedSha256: string,
  size: number,
  baseUrl: string,
  options: ArtifactDownloadOptions = {},
): Promise<string> {
  const dir = join(cacheDir, buildId)
  const target = join(dir, storedFile)
  const part = target + '.part'
  const url = `${baseUrl}/${buildId}/${encodeURIComponent(storedFile)}`
  // 停滞超时：每收到一块数据就重置，连续无数据才中断；不限制总时长。
  const stallTimeoutMs = options.stallTimeoutMs ?? ARTIFACT_STALL_TIMEOUT_MS
  const controller = new AbortController()
  let stallTimer: ReturnType<typeof setTimeout> | null = null
  const armStallTimer = () => {
    if (stallTimer !== null) clearTimeout(stallTimer)
    stallTimer = setTimeout(() => {
      controller.abort(new ArtifactFetchError(`下载停滞超过 ${stallTimeoutMs}ms：${storedFile}`))
    }, stallTimeoutMs)
  }
  const clearStallTimer = () => {
    if (stallTimer !== null) clearTimeout(stallTimer)
    stallTimer = null
  }
  armStallTimer()
  let response: Response
  try {
    response = await fetch(url, { signal: controller.signal })
  } catch (error) {
    clearStallTimer()
    throw error instanceof ArtifactFetchError ? error : new ArtifactFetchError(String(error))
  }
  if (!response.ok || !response.body) {
    clearStallTimer()
    throw new ArtifactFetchError(`下载失败（HTTP ${response.status}）：${storedFile}`)
  }
  const hash = createHash('sha256')
  // 流式落盘：安装包上百 MB，不能整个读进内存（主机版跑在手机上）。
  const out = createWriteStream(part)
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      armStallTimer()
      hash.update(chunk)
      if (!out.write(chunk)) await once(out, 'drain')
    }
    clearStallTimer()
    await new Promise<void>((resolve, reject) => {
      out.end(() => resolve())
      out.on('error', reject)
    })
    const actual = hash.digest('hex')
    if (actual !== expectedSha256) {
      throw new ArtifactFetchError(`storedSha256 校验失败：${storedFile}`)
    }
    if (statSync(part).size !== size) {
      throw new ArtifactFetchError(`大小不一致：${storedFile}`)
    }
    // 先写 .part 再 rename：中途失败不会留下看起来可用的半文件。
    await rename(part, target)
    return target
  } catch (error) {
    clearStallTimer()
    out.destroy()
    await rm(part, { force: true })
    throw diskSpaceError(error) ?? error
  }
}

/** 已解压原件的落盘路径；和压缩件放在同一 buildId 目录，换版本时随旧目录一起清掉。 */
function originalPath(cacheDir: string, buildId: string, file: string): string {
  return join(cacheDir, buildId, file)
}

/** 同一份原件的解压只做一次：并发请求共享同一个 promise。 */
const materializing = new Map<string, Promise<string>>()

/**
 * 把压缩件解压成原件并校验 sha256/size，成功后原子改名。
 * 解压写盘而不是留在内存：上百 MB 的接入器同时在内存里解压多份会把进程撑爆。
 */
async function materializeZstd(input: {
  storedPath: string
  target: string
  expectedSha256: string
  size: number
}): Promise<string> {
  const { storedPath, target, expectedSha256, size } = input
  const part = target + '.part'
  mkdirSync(dirname(target), { recursive: true })
  const hash = createHash('sha256')
  const out = createWriteStream(part)
  // 先挂错误监听：磁盘满这类写失败是异步事件，不接就会变成未处理异常把进程带走。
  let writeError: NodeJS.ErrnoException | null = null
  out.on('error', (error: NodeJS.ErrnoException) => {
    writeError = error
  })
  try {
    const source = createReadStream(storedPath).pipe(createZstdDecompress())
    for await (const chunk of source as AsyncIterable<Buffer>) {
      hash.update(chunk)
      if (!out.write(chunk)) await once(out, 'drain')
      if (writeError !== null) throw writeError
    }
    await new Promise<void>((resolve, reject) => {
      out.end(() => resolve())
      out.once('error', reject)
    })
    if (hash.digest('hex') !== expectedSha256) {
      throw new ArtifactFetchError('安装包准备失败（校验不一致）：' + basename(target))
    }
    if (statSync(part).size !== size) {
      throw new ArtifactFetchError('安装包准备失败（大小不一致）：' + basename(target))
    }
    await rename(part, target)
    return target
  } catch (error) {
    out.destroy()
    await rm(part, { force: true })
    if (error instanceof ArtifactFetchError) throw error
    const space = diskSpaceError(error)
    if (space !== null) throw space
    // zstd 解压报错（如 Data corruption detected）对用户没有意义，统一成可读的一句话。
    throw new ArtifactFetchError('安装包准备失败：' + basename(target))
  }
}

/**
 * 取到可直接发送的原件路径：缓存原件 → 镜像压缩件解压 → 缓存压缩件解压 → 远端拉取后解压。
 *
 * 每个版本、每个文件只解压一次，之后所有请求（含 Range 和断点续传）都读这份原件。
 * 没有配置缓存目录时直接报错：没有缓存就没有「只解压一次」，退回边解压边发会把进程打爆。
 */
export async function ensureArtifactOriginal(input: {
  artifactsRoot: string
  buildId: string
  file: string
  storedFile: string
  sha256: string
  size: number
  storedSha256: string
  storedSize: number
  baseUrl: string | null
  options?: ArtifactDownloadOptions
}): Promise<string> {
  const cacheDir = resolveArtifactsCacheDir()
  if (cacheDir === null) throw new ArtifactsCacheUnavailableError()
  // 进入就准备：只用镜像内文件的用户也要在换版本时清掉旧目录，不能只在远端拉取的路径上清。
  prepareCacheBuild(cacheDir, input.buildId)
  const target = originalPath(cacheDir, input.buildId, input.file)
  if (existsSync(target)) return target
  const key = input.buildId + '/' + input.file
  const existing = materializing.get(key)
  if (existing) return existing
  const task = (async () => {
    // 压缩件来源：镜像目录优先，其次缓存里的压缩件，最后按需从远端拉。
    let storedPath = join(input.artifactsRoot, input.buildId, input.storedFile)
    if (!existsSync(storedPath)) {
      storedPath = await ensureArtifactFile({
        artifactsRoot: input.artifactsRoot,
        buildId: input.buildId,
        storedFile: input.storedFile,
        storedSha256: input.storedSha256,
        storedSize: input.storedSize,
        baseUrl: input.baseUrl,
        ...(input.options === undefined ? {} : { options: input.options }),
      })
    }
    if (input.storedFile.endsWith('.zst')) {
      return materializeZstd({
        storedPath,
        target,
        expectedSha256: input.sha256,
        size: input.size,
      })
    }
    // ZIP、nupkg、APK 本身就是可发送字节，直接指过去，不用再拷一份。
    return storedPath
  })()
  materializing.set(key, task)
  try {
    return await task
  } finally {
    materializing.delete(key)
  }
}
/**
 * 取到本地可读的制品对象：本机制品目录 → 缓存 → 远端拉取。
 *
 * 全部按 storedFile 找和存，缓存里放的就是压缩件/原样对象，不预解压。
 * 下载只校验 storedSha256/storedSize；.zst 的解压由 ensureArtifactOriginal 负责。
 */
export async function ensureArtifactFile(input: {
  artifactsRoot: string
  buildId: string
  storedFile: string
  storedSha256: string
  storedSize: number
  baseUrl: string | null
  options?: ArtifactDownloadOptions
}): Promise<string> {
  const { artifactsRoot, buildId, storedFile, storedSha256, storedSize, baseUrl } = input
  const options = input.options ?? {}
  const local = join(artifactsRoot, buildId, storedFile)
  if (existsSync(local)) return local
  const cacheDir = resolveArtifactsCacheDir()
  if (!cacheDir) throw new ArtifactsCacheUnavailableError()
  const cached = join(cacheDir, buildId, storedFile)
  if (existsSync(cached)) return cached
  // 本机/缓存都没有，才需要云端基址；没有上报数据就不给用云端制品。
  if (baseUrl === null) throw new ArtifactsUnavailableError()
  prepareCacheBuild(cacheDir, buildId)
  const key = `${buildId}/${storedFile}`
  const existing = inflight.get(key)
  if (existing) return existing
  const task = download(cacheDir, buildId, storedFile, storedSha256, storedSize, baseUrl, options)
  inflight.set(key, task)
  try {
    return await task
  } finally {
    inflight.delete(key)
  }
}
