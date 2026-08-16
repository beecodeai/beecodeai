/**
 * 应用常量配置 — Web 版
 */

import { APP_ENV } from './env'

/** env 对应的 key 后缀：prod → ''（无后缀），其他 → '_v4' / '_dev' 等 */
export const KEY_SUFFIX = APP_ENV === 'prod' ? '' : `_${APP_ENV}`

/** Increment when persisted entity-ID semantics change; old caches are intentionally ignored. */
export const ENTITY_ID_STORAGE_VERSION = 'numeric-v1'

/** localStorage 存储键 */
export const STORAGE_KEYS = {
  SERVER_URL: `beecodeai${KEY_SUFFIX}_server_url`,
  LAST_READ_AT: `beecodeai${KEY_SUFFIX}_last_read_at`,
  TASK_LAST_READ: `beecodeai${KEY_SUFFIX}_task_last_read_${ENTITY_ID_STORAGE_VERSION}`,
} as const

/** 默认模型 & Provider — 兜底值，确保始终有 model 传给 SDK */
export const DEFAULT_MODEL = 'glm-5.2'
export const DEFAULT_PROVIDER_ID = 'glm52'
