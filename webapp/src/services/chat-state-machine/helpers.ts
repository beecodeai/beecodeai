/**
 * 状态机公共工具函数 — V4 flat block 模型
 */

/** 基于 seq 生成稳定的 block ID */
export function blkId(seq: number, suffix?: string): string {
  return suffix ? `blk:${seq}:${suffix}` : `blk:${seq}`
}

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

/** 回填 tool_use block 的执行结果（user.tool_result / system.task_notification 共用） */
export function resolveToolResult(
  blocks: Array<{
    type: string
    toolUseId?: string
    result?: string
    isError?: boolean
    isRunning?: boolean
  }>,
  toolUseId: string,
  result: string,
  isError: boolean,
): void {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]
    if (b.type === 'tool_use' && b.toolUseId === toolUseId) {
      b.result = result
      b.isError = isError
      b.isRunning = false
      return
    }
  }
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
