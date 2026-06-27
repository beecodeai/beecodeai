/**
 * 应用常量配置 — Web 版
 */

/** localStorage 存储键 */
export const STORAGE_KEYS = {
  DAEMON_URL: 'beecodeai_v4_daemon_url',
  AGENTD_URL: 'beecodeai_v4_agentd_url',
  LAST_READ_AT: 'beecodeai_v4_last_read_at',
  TASK_LAST_READ: 'beecodeai_v4_task_last_read',
} as const

/** 默认模型 & Provider — 兜底值，确保始终有 model 传给 SDK */
export const DEFAULT_MODEL = 'glm-5.2'
export const DEFAULT_PROVIDER_ID = 'glm52'
