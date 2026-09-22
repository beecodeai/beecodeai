/**
 * ReactionChips — 轻回复 chip
 *
 * 挂在被回复事件下方，非气泡：同一 content 聚合成一个胶囊，内联列出全部 Agent 名称。
 * 无点击、无弹层；过长自动换行。人类只展示、不发送。
 */

import { memo } from 'react'

export interface ReactionChip {
  /** 轻回复内容（emoji 或短标记） */
  content: string
  /** 该 chip 对应的 Agent；每条轻回复一个 chip，恒为单个 */
  agentIds: number[]
}

interface ReactionChipsProps {
  chips: ReactionChip[]
  getAgentName: (agentId: number) => string
}

export const ReactionChips = memo(function ReactionChips({
  chips,
  getAgentName,
}: ReactionChipsProps) {
  if (chips.length === 0) return null
  return (
    <div className="flex max-w-full min-w-0 flex-wrap gap-1">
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
