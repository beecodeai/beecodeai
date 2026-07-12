/**
 * 状态机公共工具函数 — V4 flat block 模型
 *
 * Turn 概念已删除。block 操作直接在 SessionData.blocks 上进行。
 */

import { nextId } from '@/services/chat-agent-data.js'

// Re-export for convenience
export { nextId }

/** 在 blocks 数组中找到匹配 toolUseId 的 ToolUseBlock */
export function findToolUseBlock(
  blocks: Array<{ type: string; toolUseId?: string }>,
  toolUseId: string,
): { type: string; toolUseId?: string } | undefined {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]
    if (b.type === 'tool_use' && b.toolUseId === toolUseId) return b
  }
  return undefined
}

/** 在 blocks 数组中找到匹配 toolUseId 的 SubagentBlock，返回 index */
export function findSubagentIndex(
  blocks: Array<{ type: string; toolUseId?: string }>,
  toolUseId: string,
): number {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]
    if (b.type === 'subagent' && b.toolUseId === toolUseId) return i
  }
  return -1
}

/** 在 blocks 数组中找到指定 blockId 的 block */
export function findBlockById(
  blocks: Array<{ type: string; id: string }>,
  blockId: string,
): { type: string; id: string } | undefined {
  return blocks.find((b) => b.id === blockId)
}
