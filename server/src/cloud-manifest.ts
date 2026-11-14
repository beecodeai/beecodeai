import { eq } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { cloudManifest } from './db/schema.js'

/**
 * 云端 checkup 下发的服务端视图（44871 定义，本任务消费）：
 * 只有 daemon/server 执行动作需要的引擎顺序、兼容范围与制品基址。
 *
 * 暂存语义：只有「拿到一份合法 manifest」才整体替换；null / 失败 / 形状非法
 * 一律保留上次。没有行 = 这台 server 从未成功上报过 = 云端能力不可用。
 */

export interface CloudEngineCompat {
  min: string | null
  max: string | null
}

export interface CloudEngine {
  type: string
  /** 展示顺序；null = 按 daemon 本地顺序。 */
  order: number | null
  /** 兼容范围；null = 不受限。 */
  compat: CloudEngineCompat | null
}

export interface CloudManifestBody {
  engines: CloudEngine[]
  /** 制品基址；null = 没有可用基址（远端制品不可用）。 */
  artifactsBaseUrl: string | null
}

const MANIFEST_ID = 1

function normalizeEngine(value: unknown): CloudEngine | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record.type !== 'string' || record.type.trim() === '') return null
  return {
    type: record.type.trim(),
    order: Number.isInteger(record.order) ? (record.order as number) : null,
    compat: normalizeCompat(record.compat),
  }
}

function normalizeCompat(value: unknown): CloudEngineCompat | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const min = typeof record.min === 'string' && record.min.trim() !== '' ? record.min.trim() : null
  const max = typeof record.max === 'string' && record.max.trim() !== '' ? record.max.trim() : null
  return min === null && max === null ? null : { min, max }
}

/** http/https 绝对 URL，去掉结尾斜杠；其它一律视为没有基址。 */
function normalizeBaseUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().replace(/\/+$/, '')
  if (trimmed === '') return null
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return trimmed
  } catch {
    return null
  }
}

/** 把任意 checkup 响应解析成可暂存的 manifest；形状不合法返回 null（保留上次）。 */
export function parseCheckupManifest(payload: unknown): CloudManifestBody | null {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null
  const manifest = (payload as Record<string, unknown>).manifest
  if (manifest === null || manifest === undefined) return null
  if (typeof manifest !== 'object' || Array.isArray(manifest)) return null
  const record = manifest as Record<string, unknown>
  if (!Array.isArray(record.engines)) return null
  const engines: CloudEngine[] = []
  for (const entry of record.engines) {
    const engine = normalizeEngine(entry)
    if (engine !== null) engines.push(engine)
  }
  return { engines, artifactsBaseUrl: normalizeBaseUrl(record.artifactsBaseUrl) }
}

export async function readCloudManifest(orm: ServerOrm): Promise<CloudManifestBody | null> {
  const rows = await orm
    .select({ body: cloudManifest.body })
    .from(cloudManifest)
    .where(eq(cloudManifest.id, MANIFEST_ID))
    .limit(1)
  const body = rows[0]?.body
  return body === undefined || body === null ? null : (body as CloudManifestBody)
}

/**
 * checkup 成功后整体替换暂存；返回是否写入。
 * 形状非法返回 false（调用方只记状态），不抛错——暂存失败不能连带把 checkup 判失败。
 */
export async function applyCheckupManifest(
  orm: ServerOrm,
  payload: unknown,
  now = Date.now(),
): Promise<boolean> {
  const body = parseCheckupManifest(payload)
  if (body === null) return false
  await orm
    .insert(cloudManifest)
    .values({ id: MANIFEST_ID, body, updatedAt: now })
    .onConflictDoUpdate({
      target: cloudManifest.id,
      set: { body, updatedAt: now },
    })
  return true
}

/**
 * 制品基址：只认云端下发。环境变量是本地测试/验收的覆盖（指向假 CDN），生产部署不设置。
 * 返回 null = 没有上报数据 = 远端制品不可用。
 */
export async function resolveArtifactsBaseUrl(orm: ServerOrm): Promise<string | null> {
  const override = process.env.BEECODEAI_SERVER_ARTIFACTS_BASE_URL?.trim()
  if (override !== undefined && override !== '') return override.replace(/\/+$/, '')
  const manifest = await readCloudManifest(orm)
  return manifest?.artifactsBaseUrl ?? null
}
