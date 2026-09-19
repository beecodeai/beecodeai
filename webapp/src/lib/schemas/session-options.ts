/**
 * Session Options — ConnectionStatus 类型定义
 *
 * 仅保留 ConnectionStatus；Wire*Options 已随旧接口删除。
 */

// ─── ConnectionStatus ────────────────────────────────────────────────

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting'
