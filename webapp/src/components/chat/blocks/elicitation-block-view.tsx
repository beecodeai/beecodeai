/**
 * ElicitationBlockView — 追问/澄清
 */
import { CheckCircle } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui'
import type { ElicitationBlock } from '@/types/chat'

interface ElicitationBlockViewProps {
  block: ElicitationBlock
  onRespond: (response: string) => void
}

export function ElicitationBlockView({ block, onRespond }: ElicitationBlockViewProps) {
  const [input, setInput] = useState('')

  const request = block.request as Record<string, unknown> | undefined
  const message = typeof request?.message === 'string' ? request.message : ''
  const isPending = block.status === 'pending'

  if (!isPending) {
    return (
      <div className="bg-accent/30 border border-border/60 rounded-xl px-3.5 py-2.5 text-xs">
        <div className="flex items-center gap-2">
          <div className="w-6 h-6 rounded-lg bg-success/10 flex items-center justify-center shrink-0">
            <CheckCircle size={13} className="text-success" />
          </div>
          <span className="text-foreground">已回复: {block.response || '(空)'}</span>
        </div>
      </div>
    )
  }

  return (
    <div className="bg-accent/30 border border-border/60 rounded-xl px-3.5 py-3 text-xs">
      {message && <div className="text-foreground mb-2.5 text-sm">{message}</div>}
      <div className="flex gap-2">
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && input.trim()) {
              onRespond(input.trim())
              setInput('')
            }
          }}
          placeholder="输入回复..."
          className="flex-1 px-3 py-2 rounded-lg border border-input text-sm focus:outline-none focus:ring-2 focus:ring-ring/30 focus:border-ring bg-background"
        />
        <Button
          variant="primary"
          size="sm"
          disabled={!input.trim()}
          onClick={() => {
            if (input.trim()) onRespond(input.trim())
          }}
        >
          回复
        </Button>
      </div>
    </div>
  )
}
