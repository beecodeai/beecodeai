/**
 * Stage 颜色分配 — 根据 slug hash 从预设色板取色
 */

// 预设色板（8 种颜色）
const PRESET_COLORS = [
  '#3b82f6', // 蓝
  '#22c55e', // 绿
  '#eab308', // 黄
  '#a855f7', // 紫
  '#ef4444', // 红
  '#f97316', // 橙
  '#06b6d4', // 青
  '#6b7280', // 灰
]

/** 根据 slug hash 分配颜色 */
export function getStageColor(slug: string): string {
  let hash = 0
  for (let i = 0; i < slug.length; i++) {
    hash = (hash * 31 + slug.charCodeAt(i)) | 0
  }
  return PRESET_COLORS[Math.abs(hash) % PRESET_COLORS.length]
}

/** 孤儿 stage（stage 被删除但任务仍引用）的固定颜色 */
export const ORPHANED_STAGE_COLOR = '#94a3b8' // slate-400
