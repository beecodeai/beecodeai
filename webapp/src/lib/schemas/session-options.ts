/**
 * Session Options — ConnectionStatus 类型定义
 *
 * Wire*Options schemas 已废弃（前端未使用），仅保留 ConnectionStatus。
 */

// ─── ConnectionStatus ────────────────────────────────────────────────

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting'
