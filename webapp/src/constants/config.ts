/**
 * 应用常量配置 — Web/APP 共用
 */

/** Increment when persisted entity-ID semantics change; old caches are intentionally ignored. */
export const ENTITY_ID_STORAGE_VERSION = 'numeric-v1'

/** localStorage 存储键（Web/APP 统一，不带部署代号后缀） */
export const STORAGE_KEYS = {
  SERVER_URL: 'beecodeai_server_url',
  LAST_READ_AT: 'beecodeai_last_read_at',
} as const

/** 默认模型 & Provider — 兜底值，确保始终有 model 传给 SDK */
export const DEFAULT_MODEL = 'glm-5.2'
export const DEFAULT_PROVIDER_ID = 'glm52'
