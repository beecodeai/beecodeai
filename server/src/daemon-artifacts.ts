import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { isCanonicalBuildId } from './build-id-format.js'
import type { CanonicalComputerPlatform } from './computer-platform.js'

/** 镜像内制品目录；镜像 ENV 指向 /app/server-artifacts。 */
export const DEFAULT_SERVER_ARTIFACTS_DIR = '/var/lib/beecodeai-server/artifacts'
/** computer/status 的版本列表上限；镜像只带当前 build。 */
export const MAX_DAEMON_VERSIONS = 10

export function resolveServerArtifactsDir(): string {
  const value = process.env.BEECODEAI_SERVER_ARTIFACTS_DIR?.trim()
  return value ? value : DEFAULT_SERVER_ARTIFACTS_DIR
}

/** `app-server` 是主机版（手机服务端版）APK：与标准客户端同为 android/universal/apk，必须有独立类型才能区分。 */
export const ARTIFACT_KINDS = [
  'daemon',
  'desktop',
  'setup',
  'app',
  'app-server',
  'feed',
  'update',
] as const

const artifactFileSchema = z.object({
  file: z.string().min(1),
  kind: z.enum(ARTIFACT_KINDS),
  platform: z.string(),
  arch: z.string(),
  format: z.string(),
  sha256: z.string(),
  size: z.number(),
  /**
   * 构建目录、镜像与 CDN 上的真实对象名（.zst / .zip / 与 file 同名的原件）。
   * file 仍是下载名和 sha256/size 的归属对象；大体积二进制存压缩态，读的时候按它找盘上文件。
   */
  storedFile: z.string().min(1),
  /** storedFile 的字节数。 */
  storedSize: z.number(),
  /** storedFile 的 sha256：下载后先校验它，不用等解压。 */
  storedSha256: z.string(),
  displayName: z.string().optional(),
  channel: z.string().optional(),
})

export const daemonArtifactMetadataSchema = z.object({
  schemaVersion: z.literal(2),
  buildId: z.string(),
  gitSha: z.string(),
  createdAt: z.number(),
  files: z.array(artifactFileSchema),
})

export type DaemonArtifactMetadata = z.infer<typeof daemonArtifactMetadataSchema>

export interface DaemonInstallPlan {
  buildId: string
  path: string
  sha256: string
  /** 盘上和缓存里的真实对象名，可用性检查按它找。 */
  storedFile: string
}

/**
 * 读取单个 build 的 metadata.json。只认「可解析且 metadata.buildId 等于目录名」的目录，
 * 其余（缺失/坏 JSON/结构不符/buildId 不一致）一律视为不存在。
 */
export function readDaemonArtifactMetadata(
  root: string,
  buildId: string,
): DaemonArtifactMetadata | null {
  if (!isCanonicalBuildId(buildId)) return null
  let raw: string
  try {
    raw = readFileSync(join(root, buildId, 'metadata.json'), 'utf8')
  } catch {
    return null
  }
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return null
  }
  const parsed = daemonArtifactMetadataSchema.safeParse(json)
  if (!parsed.success) return null
  if (parsed.data.buildId !== buildId) return null
  return parsed.data
}

/**
 * 按 /dl/<buildId>/<file> 解析下载响应的中文文件名（metadata.displayName）。
 * 没有 displayName 时返回 undefined，调用方保持原始文件名。
 */
export function resolveArtifactDisplayName(root: string, path: string): string | undefined {
  const match = /^\/dl\/([^/]+)\/([^/]+)$/.exec(path)
  if (!match) return undefined
  const [, buildId, file] = match
  if (!buildId || !file) return undefined
  const metadata = readDaemonArtifactMetadata(root, buildId)
  if (!metadata) return undefined
  return metadata.files.find((candidate) => candidate.file === file)?.displayName
}

/** 扫描制品目录得到可用 buildId，新→旧，最多 MAX_DAEMON_VERSIONS 个。目录缺失返回空数组。 */
export function listDaemonBuildIds(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && isCanonicalBuildId(entry.name))
      .map((entry) => entry.name)
      .filter((buildId) => readDaemonArtifactMetadata(root, buildId) !== null)
      .sort((left, right) => right.localeCompare(left))
      .slice(0, MAX_DAEMON_VERSIONS)
  } catch {
    return []
  }
}

/** 按 kind=daemon + platform/arch 解析 host 可下载的相对路径与 sha256。 */
export function resolveDaemonInstallPlan(
  root: string,
  buildId: string,
  platform: CanonicalComputerPlatform | null,
  arch: string | null,
): DaemonInstallPlan | null {
  const metadata = readDaemonArtifactMetadata(root, buildId)
  if (!metadata || platform === null || arch === null) return null
  const file = metadata.files.find(
    (candidate) =>
      candidate.kind === 'daemon' &&
      candidate.platform === platform &&
      candidate.arch === arch &&
      candidate.format === 'raw',
  )
  if (!file) return null
  return {
    buildId,
    path: `/dl/${buildId}/${file.file}`,
    sha256: file.sha256,
    storedFile: file.storedFile,
  }
}

/** 按 kind + platform + arch 找一个文件，供 /install.sh / /install.ps1 生成时使用。 */
export function findArtifactFile(
  metadata: DaemonArtifactMetadata,
  kind: string,
  platform: string,
  arch: string,
) {
  return metadata.files.find(
    (candidate) =>
      candidate.kind === kind && candidate.platform === platform && candidate.arch === arch,
  )
}
