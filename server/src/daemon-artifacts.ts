import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { isCanonicalBuildId } from './build-id-format.js'
import type { CanonicalComputerPlatform } from './computer-platform.js'

/** 宿主制品目录默认值；Server 部署脚本把 /dl 静态托管指向它（§4.1）。 */
export const DEFAULT_SERVER_ARTIFACTS_DIR = '/var/lib/beecodeai-server/artifacts'
/** computer/status 与选择版本列表只保留最近 N 个（§4.1）。 */
export const MAX_DAEMON_VERSIONS = 10

export function resolveServerArtifactsDir(): string {
  const value = process.env.BEECODEAI_SERVER_ARTIFACTS_DIR?.trim()
  return value ? value : DEFAULT_SERVER_ARTIFACTS_DIR
}

/** Linux 平台包内 Rust host（beecodeai-desktop）的构建审计（additive）。 */
const desktopAuditSchema = z.object({
  file: z.string(),
  sha256: z.string(),
  size: z.number(),
  buildId: z.string(),
  arch: z.string(),
})

const artifactTargetSchema = z.object({
  target: z.string(),
  platform: z.string(),
  arch: z.string(),
  file: z.string(),
  displayName: z.string().optional(),
  format: z.string(),
  sha256: z.string(),
  size: z.number(),
  desktop: desktopAuditSchema.optional(),
})

const artifactAppSchema = z.object({
  file: z.string(),
  displayName: z.string().optional(),
})

export const daemonArtifactMetadataSchema = z.object({
  schemaVersion: z.number(),
  buildId: z.string(),
  gitSha: z.string(),
  createdAt: z.number(),
  targets: z.array(artifactTargetSchema),
  apps: z.array(artifactAppSchema).optional(),
})

export type DaemonArtifactMetadata = z.infer<typeof daemonArtifactMetadataSchema>

export interface DaemonInstallPlan {
  buildId: string
  path: string
  sha256: string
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
 * 按 `/dl/<buildId>/<file>` 请求路径解析下载响应使用的中文文件名（metadata displayName）。
 * 旧构建没有 displayName 时返回 undefined，调用方保持原始文件名。
 */
export function resolveArtifactDisplayName(root: string, path: string): string | undefined {
  const match = /^\/dl\/([^/]+)\/([^/]+)$/.exec(path)
  if (!match) return undefined
  const [, buildId, file] = match
  if (!buildId || !file) return undefined
  const metadata = readDaemonArtifactMetadata(root, buildId)
  if (!metadata) return undefined
  const target = metadata.targets.find((candidate) => candidate.file === file)
  if (target?.displayName) return target.displayName
  return metadata.apps?.find((candidate) => candidate.file === file)?.displayName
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

/** 按 canonical target 名（如 windows-x64）把目标 build 解析成 host 可下载的相对路径与 sha256（§4.4）。 */
export function resolveDaemonInstallPlan(
  root: string,
  buildId: string,
  platform: CanonicalComputerPlatform | null,
  arch: string | null,
): DaemonInstallPlan | null {
  const metadata = readDaemonArtifactMetadata(root, buildId)
  if (!metadata || platform === null || arch === null) return null
  // Match the daemon artifact by canonical target name (e.g. windows-x64),
  // never by platform+arch: Windows publishes both a raw daemon target and a
  // `-setup` installer target that share platform/arch.
  const target = metadata.targets.find((candidate) => candidate.target === `${platform}-${arch}`)
  if (!target) return null
  // Windows 只接受裸 daemon exe；pre-T8 构建的 windows-x64 是 NSIS Setup，
  // 不能作为 host 就地替换来源（也不允许执行它）。此处干净失败，由上层报 failed。
  if (platform === 'windows' && target.format !== 'raw') return null
  return {
    buildId,
    path: `/dl/${buildId}/${target.file}`,
    sha256: target.sha256,
  }
}
