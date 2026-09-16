/**
 * 搜索索引名的单一真源。
 *
 * 活跃索引名、重建用的构建索引名（`<index>_build_<operationId>`）与陈旧构建索引的
 * 识别前缀全部从这里的同一个值派生，避免出现"活跃名换了、构建名没换"的半配置状态。
 */

/** 未配置时的索引名，与历史硬编码值一致：不配置 = 行为不变。 */
export const DEFAULT_INDEX_NAME = 'tasks'

/**
 * `0028` 迁移之前的历史重建行没有 `indexName`：当时所有构建索引都叫 `tasks_build_*`。
 *
 * 这个常量是**历史事实**，不是"当前默认值"——不可替换为 `DEFAULT_INDEX_NAME`：默认值
 * 将来若变更，用它清理会把旧名下的构建索引错认成另一个索引的孤儿。
 */
export const LEGACY_INDEX_NAME = 'tasks'

/** 与 `serverConfigs.key` 的列宽一致（varchar(120)），避免配置合法但索引名无法表达。 */
export const MAX_INDEX_NAME_LENGTH = 120

/** Meilisearch uid 允许的字符集（本仓库进一步收紧到 120 字符）。 */
const INDEX_NAME_PATTERN = /^[A-Za-z0-9_-]+$/

export type IndexNameSource = 'configured' | 'default'

export type IndexNameResolution =
  | { ok: true; indexName: string; source: IndexNameSource }
  | { ok: false; reason: 'invalid'; indexName: string }

/**
 * 解析活跃索引名。`configured` 为 `undefined`/`null`/空白串时回落到默认名；
 * 显式配置但非法（空、超长、含非法字符）时**不回退**，而是返回 `invalid`，
 * 由调用方把搜索标记为不可用并暴露 `configError`，避免静默写进错误的索引。
 */
export function resolveIndexName(configured?: string | null): IndexNameResolution {
  if (configured === undefined || configured === null || configured.trim() === '') {
    return { ok: true, indexName: DEFAULT_INDEX_NAME, source: 'default' }
  }
  const candidate = configured.trim()
  if (candidate.length > MAX_INDEX_NAME_LENGTH || !INDEX_NAME_PATTERN.test(candidate)) {
    return { ok: false, reason: 'invalid', indexName: DEFAULT_INDEX_NAME }
  }
  return { ok: true, indexName: candidate, source: 'configured' }
}

/**
 * 陈旧构建索引前缀：同一活跃索引下的所有历史构建索引都以此开头。
 *
 * 陈旧集合的完整来源是 `searchRebuilds` 全表（该表行**从不删除**），因此清理时按
 * operationId 逐个派生即可；前缀在这里的作用是保证"构建名"只有一个派生点。
 */
export function staleBuildIndexPrefix(indexName: string): string {
  return `${indexName}_build_`
}

/** 重建期间的构建索引名：每次重建一个，避免与活跃索引互相污染。 */
export function buildIndexName(indexName: string, operationId: number): string {
  return `${staleBuildIndexPrefix(indexName)}${operationId}`
}
