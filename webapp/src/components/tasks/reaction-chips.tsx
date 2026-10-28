/**
 * ReactionChips — 轻回复 chip
 *
 * 挂在被回复事件下方，非气泡：每条轻回复一个独立 chip（emoji + 单个 Agent 名）。
 * 无点击、无弹层；多行时按卡片轴对齐（消息卡片随消息侧，居中系统卡片居中）。
 */

import { memo } from 'react'
import { cn } from '@/lib/utils'

export type ReactionAlign = 'start' | 'end' | 'center'

/** 流程动作的 emoji 信号（accept / reject 共用）；长 accept 评论正常展示，chip 只显示 ✅；短 accept reaction 在 chip 显示正文。 */
export const WORKFLOW_ACTION_EMOJI: Partial<Record<string, string>> = {
  accept: '✅',
  reject: '❌',
}

export function workflowActionEmoji(action: string | undefined | null): string | undefined {
  if (!action) return undefined
  return WORKFLOW_ACTION_EMOJI[action]
}

export interface ReactionChip {
  /** 轻回复内容（emoji 或短标记） */
  content: string
  /** 该 chip 对应的 Agent；每条轻回复一个 chip，恒为单个 */
  agentIds: number[]
}

interface ReactionChipsProps {
  chips: ReactionChip[]
  getAgentName: (agentId: number) => string
  /** 多行时按卡片轴对齐：Agent start / User end / 居中系统卡片 center */
  align?: ReactionAlign
}

export const ReactionChips = memo(function ReactionChips({
  chips,
  getAgentName,
  align = 'start',
}: ReactionChipsProps) {
  if (chips.length === 0) return null
  return (
    <div
      className={cn(
        'flex max-w-full min-w-0 flex-wrap gap-1',
        align === 'end' ? 'justify-end' : align === 'center' ? 'justify-center' : 'justify-start',
      )}
    >
      {chips.map((chip) => {
        const names = chip.agentIds.map((agentId) => getAgentName(agentId)).join('、')
        return (
          <span
            key={`${chip.content}:${chip.agentIds.join(',')}`}
            className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-full bg-accent px-2 py-0.5 text-[12.5px] leading-[22px] text-accent-foreground"
          >
            <span className="shrink-0">{chip.content}</span>
            {names && <span className="min-w-0 whitespace-normal break-words">{names}</span>}
          </span>
        )
      })}
    </div>
  )
})
