/**
 * UserMessageBlockView — V4
 *
 * Daemon user prompt: bg-muted 背景, 默认展开, max-h-64
 * Echo: 无特殊背景, 默认折叠, max-h-64
 */

import { useState } from 'react'
import type { UserMessageBlock } from '@/types/chat'

export function UserMessageBlockView({ block }: { block: UserMessageBlock }) {
  const isDaemon = block.source === 'daemon'
  const [expanded, setExpanded] = useState(isDaemon)

  const bg = isDaemon ? 'bg-muted rounded-lg' : ''
  const maxH = expanded ? 'max-h-64 overflow-auto' : 'max-h-16 overflow-hidden'

  return (
    <div
      className={`w-full ${bg} px-4 py-2.5 text-sm leading-relaxed whitespace-pre-wrap break-words ${maxH}`}
    >
      {!isDaemon && (
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          className="text-xs text-muted-foreground hover:text-foreground mb-1"
        >
          {expanded ? '▾' : '▸'} 用户输入回显
        </button>
      )}
      {expanded && <div className={isDaemon ? '' : 'mt-1'}>{block.content}</div>}
    </div>
  )
}
