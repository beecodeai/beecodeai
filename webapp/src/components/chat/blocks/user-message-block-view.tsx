/**
 * UserMessageBlockView — V4
 *
 * 用户消息回显块，使用 CollapsibleCard 保持与其他 block 一致的交互体验。
 *
 * daemon: 用户发送给 Agent 的实际消息（bg-muted 背景区分），默认展开
 * echo:   Runtime 回显，默认折叠
 */
import { User } from 'lucide-react'
import { useState } from 'react'
import type { UserMessageBlock } from '@/types/chat'
import { CollapsibleCard } from '../collapsible-card'

export function UserMessageBlockView({ block }: { block: UserMessageBlock }) {
  const isDaemon = block.source === 'daemon'
  const [expanded, setExpanded] = useState(isDaemon)
  const preview = block.content.slice(0, 60).replace(/\n/g, ' ')

  return (
    <CollapsibleCard
      expanded={expanded}
      onToggle={() => setExpanded(!expanded)}
      icon={<User size={14} className="text-muted-foreground shrink-0" />}
      title={preview}
      expandedTitle={<span className="text-muted-foreground">用户消息</span>}
      className={isDaemon ? 'bg-muted' : ''}
    >
      <div className="text-sm leading-relaxed whitespace-pre-wrap break-words max-h-64 overflow-auto">
        {block.content}
      </div>
    </CollapsibleCard>
  )
}
