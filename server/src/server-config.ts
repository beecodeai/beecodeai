import { eq } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { serverConfigs } from './db/schema.js'
import { DEFAULT_INDEX_NAME } from './search/index-name.js'
import type { SecretBox } from './secret-box.js'
import { SECRET_AAD } from './secret-fields.js'

/**
 * 数据库驱动的运行时远程配置。
 *
 * 只登记明确需要的键（不开放任意键）。**注册表的 key 就是环境变量名**，读写环境变量
 * 与数据库都用同一个字符串，不存在"短名 ↔ 环境变量"的第二套写法。生效优先级固定为
 * `数据库行 > 环境变量 > 默认值`（构造函数/测试注入的显式参数由调用方自行前置），
 * 且每个键都标出来源，避免"配了但没生效"与"生效的其实是默认值"无法区分。
 */

export type ServerConfigKind = 'plain' | 'secret'
export type ServerConfigSource = 'database' | 'environment' | 'default'
/** 配置界面分组：搜索配置与 Git 配置各看一组，互不串页。 */
export type ServerConfigGroup = 'search' | 'gitea'

export type ServerConfigKeyDefinition = {
  /** 配置键，同时也是环境变量名。 */
  key: string
  label: string
  /** `secret` 只告诉界面"默认以掩码呈现"，不改变回读语义。 */
  kind: ServerConfigKind
  /** 该键归属的配置界面分组。 */
  group: ServerConfigGroup
  fallback: string
}

export const SERVER_CONFIG_KEYS: readonly ServerConfigKeyDefinition[] = [
  {
    key: 'BEECODEAI_SERVER_MEILISEARCH_URL',
    label: '服务地址',
    kind: 'plain',
    group: 'search',
    fallback: '',
  },
  {
    key: 'BEECODEAI_SERVER_MEILISEARCH_API_KEY',
    label: '访问密钥',
    kind: 'secret',
    group: 'search',
    fallback: '',
  },
  {
    key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX',
    label: '索引名称',
    kind: 'plain',
    group: 'search',
    fallback: DEFAULT_INDEX_NAME,
  },
  {
    key: 'BEECODEAI_SERVER_GITEA_URL',
    label: 'Gitea 地址',
    kind: 'plain',
    group: 'gitea',
    fallback: '',
  },
  {
    key: 'BEECODEAI_SERVER_GITEA_SERVICE_TOKEN',
    label: '服务令牌',
    kind: 'secret',
    group: 'gitea',
    fallback: '',
  },
  {
    key: 'BEECODEAI_SERVER_GITEA_SSO_SOURCE_NAME',
    label: '登录源名',
    kind: 'plain',
    group: 'gitea',
    fallback: 'beecodeai',
  },
  {
    key: 'BEECODEAI_SERVER_OIDC_CLIENT_ID',
    label: 'OIDC 客户端 ID',
    kind: 'plain',
    group: 'gitea',
    fallback: 'beecodeai',
  },
  {
    key: 'BEECODEAI_SERVER_OIDC_CLIENT_SECRET',
    label: 'OIDC 客户端密钥',
    kind: 'secret',
    group: 'gitea',
    fallback: '',
  },
]

const KEY_BY_NAME = new Map(SERVER_CONFIG_KEYS.map((definition) => [definition.key, definition]))

/** 回传真实值：密钥同样回显，界面默认以掩码呈现并可切换显示（Boss 决定）。 */
export type ServerConfigEntry = {
  key: string
  label: string
  kind: ServerConfigKind
  source: ServerConfigSource
  value: string
  /**
   * 忽略数据库行后的回落值（环境变量 > 默认值）。界面在"本项未在界面设置"时用它做占位提示，
   * 用户清除界面设置后也能立刻看到会生效的值。
   */
  inheritedValue: string
}

/** 已登记键的数据库行（只含数据库中真实存在的行）。 */
export type ServerConfigRows = Map<string, { value: string; updatedAt: number }>

/** 环境变量提供的值；空串视为未提供（与其它 `BEECODEAI_SERVER_*` 读取一致）。 */
export function serverConfigEnvValue(env: NodeJS.ProcessEnv, key: string): string | null {
  if (!KEY_BY_NAME.has(key)) return null
  const value = env[key]
  return value === undefined || value === '' ? null : value
}

export async function readServerConfigRows(
  db: ServerOrm,
  box: SecretBox,
): Promise<ServerConfigRows> {
  const rows = await db
    .select({
      key: serverConfigs.key,
      value: serverConfigs.value,
      updatedAt: serverConfigs.updatedAt,
    })
    .from(serverConfigs)
  return new Map(
    rows.map((row) => [
      row.key,
      { value: box.open(SECRET_AAD.serverConfigsValue, row.value), updatedAt: row.updatedAt },
    ]),
  )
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

/** 该键是否属于 Git/Gitea 分组；serverConfig/update 用它决定是否重建 OIDC provider。 */
export function isGiteaConfigKey(key: string): boolean {
  return KEY_BY_NAME.get(key)?.group === 'gitea'
}

export function listServerConfigs(
  rows: ServerConfigRows,
  env: NodeJS.ProcessEnv,
  group: ServerConfigGroup = 'search',
): { items: ServerConfigEntry[] } {
  const items = SERVER_CONFIG_KEYS.flatMap((definition) => {
    if (definition.group !== group) return []
    const { value, source } = resolveServerConfigValue(definition.key, rows, env)
    return {
      key: definition.key,
      label: definition.label,
      kind: definition.kind,
      source,
      value,
      inheritedValue: serverConfigEnvValue(env, definition.key) ?? definition.fallback,
    } satisfies ServerConfigEntry
  })
  return { items }
}

export type ServerConfigUpdateEntry = { key: string; value: string } | { key: string; clear: true }

export type ServerConfigReceipt =
  | { key: string; updatedAt: number }
  | { key: string; cleared: boolean }

export type ServerConfigPlan =
  | { ok: true; at: number; entries: ServerConfigUpdateEntry[] }
  | { ok: false; reason: 'unknown-key' | 'empty-value' }

/**
 * 纯函数：校验一批 entry 是否可执行。不碰数据库，便于对"空串是否合法、clear 与 value
 * 能否同现"直接断言。不做额外防御：不限制操作者、不做跨键一致性守卫（Boss 决定）。
 */
export function planServerConfigUpdate(
  entries: ServerConfigUpdateEntry[],
  at: number,
): ServerConfigPlan {
  for (const entry of entries) {
    if (!KEY_BY_NAME.has(entry.key)) return { ok: false, reason: 'unknown-key' }
    if ('clear' in entry) continue
    // 空串不是"清除"，也不是合法配置值：清除有独立形状 `{key, clear:true}`。
    if (entry.value === '') return { ok: false, reason: 'empty-value' }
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
  box: SecretBox,
  options?: {
    /** 与配置写入同一事务；抛错则整批回滚（A 类 fail-closed）。 */
    recordEntry?: (
      tx: Parameters<Parameters<ServerOrm['transaction']>[0]>[0],
      entry: ServerConfigUpdateEntry,
    ) => Promise<void>
  },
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
      const sealed = box.seal(SECRET_AAD.serverConfigsValue, entry.value)
      await tx
        .insert(serverConfigs)
        .values({
          key: entry.key,
          value: sealed,
          updatedAt: plan.at,
          updatedByUserId: byUserId,
        })
        // 同值重写同样推进 updatedAt/updatedByUserId：时间列的口径是"本行最后写入时间"，
        // 不是"值最后变化时间"，否则 APP 无法用它判断"我这次保存生效了没有"。
        .onConflictDoUpdate({
          target: serverConfigs.key,
          set: { value: sealed, updatedAt: plan.at, updatedByUserId: byUserId },
        })
      applied.set(entry.key, plan.at)
    }
    if (options?.recordEntry) for (const entry of plan.entries) await options.recordEntry(tx, entry)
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
