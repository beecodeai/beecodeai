import { eq } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { serverConfigs } from './db/schema.js'
import { DEFAULT_INDEX_NAME } from './search/index-name.js'

/**
 * 数据库驱动的运行时远程配置。
 *
 * 只登记明确需要的键（不开放任意键）。每个键都有默认值、可覆盖它的环境变量、
 * 以及是否为不可回读的密钥。生效优先级固定为
 * `数据库行 > 环境变量 > 默认值`（构造函数/测试注入的显式参数由调用方自行前置），
 * 且每个键都标出来源，避免"配了但没生效"与"生效的其实是默认值"无法区分。
 */

export type ServerConfigKind = 'plain' | 'secret'
export type ServerConfigSource = 'database' | 'environment' | 'default'

export type ServerConfigKeyDefinition = {
  key: string
  label: string
  kind: ServerConfigKind
  envVar: string
  fallback: string
}

export const SERVER_CONFIG_KEYS: readonly ServerConfigKeyDefinition[] = [
  {
    key: 'meilisearch.url',
    label: 'Meilisearch 地址',
    kind: 'plain',
    envVar: 'BEECODEAI_SERVER_MEILISEARCH_URL',
    fallback: '',
  },
  {
    key: 'meilisearch.apiKey',
    label: 'Meilisearch 密钥',
    kind: 'secret',
    envVar: 'BEECODEAI_SERVER_MEILISEARCH_API_KEY',
    fallback: '',
  },
  {
    key: 'meilisearch.indexName',
    label: '搜索索引名',
    kind: 'plain',
    envVar: 'BEECODEAI_SERVER_MEILISEARCH_INDEX',
    fallback: DEFAULT_INDEX_NAME,
  },
]

const KEY_BY_NAME = new Map(SERVER_CONFIG_KEYS.map((definition) => [definition.key, definition]))

/** 掩码只揭示尾部 4 位；不足 8 位时不给掩码（否则等于把密钥本身发出去）。 */
const MASK_MIN_LENGTH = 8
const MASK_LENGTH = 4

export type ServerConfigEntry = {
  key: string
  label: string
  kind: ServerConfigKind
  source: ServerConfigSource
  value?: string
  hasValue: boolean
  maskedValue: string | null
}

/** 已登记键的数据库行（只含数据库中真实存在的行）。 */
export type ServerConfigRows = Map<string, { value: string; updatedAt: number }>

export function isServerConfigKey(key: string): boolean {
  return KEY_BY_NAME.has(key)
}

export function serverConfigDefinition(key: string): ServerConfigKeyDefinition | null {
  return KEY_BY_NAME.get(key) ?? null
}

/** 环境变量提供的值；空串视为未提供（与其它 `BEECODEAI_SERVER_*` 读取一致）。 */
export function serverConfigEnvValue(env: NodeJS.ProcessEnv, key: string): string | null {
  const definition = KEY_BY_NAME.get(key)
  if (!definition) return null
  const value = env[definition.envVar]
  return value === undefined || value === '' ? null : value
}

export async function readServerConfigRows(db: ServerOrm): Promise<ServerConfigRows> {
  const rows = await db
    .select({
      key: serverConfigs.key,
      value: serverConfigs.value,
      updatedAt: serverConfigs.updatedAt,
    })
    .from(serverConfigs)
  return new Map(rows.map((row) => [row.key, { value: row.value, updatedAt: row.updatedAt }]))
}

/** 单个键的生效值：数据库行 > 环境变量 > 默认值。 */
export function resolveServerConfigValue(
  key: string,
  rows: ServerConfigRows,
  env: NodeJS.ProcessEnv,
): { value: string; source: ServerConfigSource } {
  const definition = KEY_BY_NAME.get(key)
  if (!definition) throw new Error(`Unknown server config key: ${key}`)
  const row = rows.get(key)
  if (row) return { value: row.value, source: 'database' }
  const fromEnv = serverConfigEnvValue(env, key)
  if (fromEnv !== null) return { value: fromEnv, source: 'environment' }
  return { value: definition.fallback, source: 'default' }
}

export function listServerConfigs(
  rows: ServerConfigRows,
  env: NodeJS.ProcessEnv,
): { items: ServerConfigEntry[] } {
  const items = SERVER_CONFIG_KEYS.map((definition) => {
    const { value, source } = resolveServerConfigValue(definition.key, rows, env)
    const entry: ServerConfigEntry = {
      key: definition.key,
      label: definition.label,
      kind: definition.kind,
      source,
      hasValue: value !== '',
      maskedValue: null,
    }
    if (definition.kind === 'plain') {
      entry.value = value
      return entry
    }
    // 密钥永不回读：只给尾 4 位掩码；来自环境变量的密钥连掩码都不给。
    if (source === 'environment') return entry
    entry.maskedValue = value.length >= MASK_MIN_LENGTH ? value.slice(-MASK_LENGTH) : null
    return entry
  })
  return { items }
}

export type ServerConfigUpdateEntry = { key: string; value: string } | { key: string; clear: true }

export type ServerConfigReceipt =
  | { key: string; updatedAt: number }
  | { key: string; cleared: boolean }

export type ServerConfigSnapshot = {
  rows: ServerConfigRows
  env: NodeJS.ProcessEnv
}

export type ServerConfigPlan =
  | { ok: true; at: number; entries: ServerConfigUpdateEntry[] }
  | { ok: false; reason: 'unknown-key' | 'empty-value' | 'api-key-guard' }

/**
 * 纯函数：校验一批 entry 是否可执行。不碰数据库，便于对
 * "空串是否合法、clear 与 value 能否同现、清除密钥是否会让配置自相矛盾" 直接断言。
 */
export function planServerConfigUpdate(
  entries: ServerConfigUpdateEntry[],
  snapshot: ServerConfigSnapshot,
  at: number,
): ServerConfigPlan {
  for (const entry of entries) {
    if (!KEY_BY_NAME.has(entry.key)) return { ok: false, reason: 'unknown-key' }
    if ('clear' in entry) continue
    // 空串不是"清除"，也不是合法配置值：清除有独立形状 `{key, clear:true}`。
    if (entry.value === '') return { ok: false, reason: 'empty-value' }
  }
  // 守卫（仅针对 clear）：地址已经是数据库来源、而密钥只存在于环境变量时，清除密钥会让
  // 服务彻底不可用（地址在库里、密钥随机器走）。这是配置自相矛盾，直接拒绝。
  const urlFromDatabase =
    snapshot.rows.has('meilisearch.url') ||
    entries.some((entry) => entry.key === 'meilisearch.url' && 'value' in entry)
  const envHasApiKey = serverConfigEnvValue(snapshot.env, 'meilisearch.apiKey') !== null
  const clearsApiKey = entries.some(
    (entry) => entry.key === 'meilisearch.apiKey' && 'clear' in entry,
  )
  if (clearsApiKey && urlFromDatabase && envHasApiKey) {
    return { ok: false, reason: 'api-key-guard' }
  }
  return { ok: true, at, entries }
}

export type ServerConfigApplied = {
  applied: Map<string, number>
  cleared: Map<string, number>
}

export async function applyServerConfigPlan(
  db: ServerOrm,
  plan: Extract<ServerConfigPlan, { ok: true }>,
  byUserId: number,
): Promise<ServerConfigApplied> {
  const applied = new Map<string, number>()
  const cleared = new Map<string, number>()
  await db.transaction(async (tx) => {
    for (const entry of plan.entries) {
      if ('clear' in entry) {
        const result = await tx.delete(serverConfigs).where(eq(serverConfigs.key, entry.key))
        cleared.set(entry.key, result.rowCount ?? 0)
        continue
      }
      await tx
        .insert(serverConfigs)
        .values({
          key: entry.key,
          value: entry.value,
          updatedAt: plan.at,
          updatedByUserId: byUserId,
        })
        // 同值重写同样推进 updatedAt/updatedByUserId：时间列的口径是"本行最后写入时间"，
        // 不是"值最后变化时间"，否则 APP 无法用它判断"我这次保存生效了没有"。
        .onConflictDoUpdate({
          target: serverConfigs.key,
          set: { value: entry.value, updatedAt: plan.at, updatedByUserId: byUserId },
        })
      applied.set(entry.key, plan.at)
    }
  })
  return { applied, cleared }
}

/** 回执与 entry **一一对应且顺序一致**：写回执给时间戳，清除回执给是否真的删到了行。 */
export function receiptsFor(
  entries: ServerConfigUpdateEntry[],
  result: ServerConfigApplied,
): ServerConfigReceipt[] {
  return entries.map((entry) =>
    'clear' in entry
      ? { key: entry.key, cleared: (result.cleared.get(entry.key) ?? 0) > 0 }
      : { key: entry.key, updatedAt: result.applied.get(entry.key) ?? 0 },
  )
}

/** 清除审计：提交成功后才写，且**只记键与操作者**，不记值。 */
export function logServerConfigClear(
  entries: Array<{ key: string; byUserId: number; at: number }>,
  log: (message: string, fields: Record<string, unknown>) => void = (message, fields) =>
    console.log(message, fields),
): void {
  for (const entry of entries) {
    log('[server-config] clear', { key: entry.key, byUserId: entry.byUserId, at: entry.at })
  }
}
