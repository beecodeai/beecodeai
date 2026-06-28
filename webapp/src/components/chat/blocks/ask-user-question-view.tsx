/**
 * AskUserQuestionBlockView — agent 向用户提问（选择题 UI）
 */
import { CheckCircle, MessageSquare, XCircle } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui'
import { cn } from '@/lib/utils'
import type { AskUserQuestionBlock } from '@/types/chat'

interface AskUserQuestionBlockViewProps {
  block: AskUserQuestionBlock
  onApprove: (answers: Record<string, string>) => void
  onDeny: () => void
}

export function AskUserQuestionBlockView({
  block,
  onApprove,
  onDeny,
}: AskUserQuestionBlockViewProps) {
  const [selections, setSelections] = useState<Record<string, string>>({})
  const isPending = block.status === 'pending'

  const handleSelect = (questionText: string, optionLabel: string) => {
    setSelections((prev) => ({ ...prev, [questionText]: optionLabel }))
  }

  const handleSubmit = () => {
    // Include all answers — questions without selection get empty string
    const answers: Record<string, string> = {}
    for (const q of block.questions) {
      answers[q.question] = selections[q.question] ?? ''
    }
    onApprove(answers)
  }

  const allAnswered = block.questions.every((q) => selections[q.question])

  if (!isPending) {
    return (
      <div className="bg-accent/30 border border-border/60 rounded-xl px-3.5 py-2.5 text-xs">
        <div className="flex items-center gap-2">
          <div className="w-6 h-6 rounded-lg bg-success/10 flex items-center justify-center shrink-0">
            <CheckCircle size={13} className="text-success" />
          </div>
          <span className="text-foreground">
            {block.status === 'approved' ? '已回答' : '已跳过'}
          </span>
        </div>
        {block.status === 'approved' && Object.keys(block.answers).length > 0 && (
          <div className="mt-2 ml-8 space-y-1">
            {Object.entries(block.answers).map(([q, a]) => (
              <div key={q} className="text-muted-foreground">
                <span className="font-medium">{q}</span>
                {a && <span className="ml-1">→ {a}</span>}
              </div>
            ))}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="bg-primary/10 border border-primary/30 rounded-xl px-3.5 py-3 space-y-3">
      <div className="flex items-center gap-2 text-xs font-medium text-primary">
        <MessageSquare size={14} />
        <span>Agent 提问</span>
      </div>
      {block.questions.map((q) => (
        <div key={q.question} className="space-y-1.5">
          <div className="text-sm text-foreground font-medium">{q.question}</div>
          <div className="space-y-1">
            {q.options.map((opt) => {
              const isSelected = selections[q.question] === opt.label
              return (
                <button
                  type="button"
                  key={opt.label}
                  onClick={() => handleSelect(q.question, opt.label)}
                  className={cn(
                    'w-full text-left px-3 py-2 rounded-lg border text-sm transition-colors',
                    isSelected
                      ? 'bg-primary/15 border-primary/50 text-foreground'
                      : 'bg-background border-border/50 text-foreground hover:bg-muted/50',
                  )}
                >
                  <div className="flex items-center gap-2">
                    <div
                      className={cn(
                        'w-4 h-4 rounded-full border-2 flex items-center justify-center shrink-0',
                        isSelected ? 'border-primary' : 'border-muted-foreground/40',
                      )}
                    >
                      {isSelected && <div className="w-2 h-2 rounded-full bg-primary" />}
                    </div>
                    <div>
                      <div className="font-medium">{opt.label}</div>
                      {opt.description && (
                        <div className="text-xs text-muted-foreground mt-0.5">
                          {opt.description}
                        </div>
                      )}
                    </div>
                  </div>
                </button>
              )
            })}
          </div>
        </div>
      ))}
      <div className="flex gap-2 pt-1">
        <Button
          variant="primary"
          size="sm"
          className="bg-success hover:bg-success/90"
          disabled={!allAnswered}
          onClick={handleSubmit}
        >
          <CheckCircle size={12} className="mr-1" />
          确认
        </Button>
        <Button variant="destructive" size="sm" onClick={onDeny}>
          <XCircle size={12} className="mr-1" />
          跳过
        </Button>
      </div>
    </div>
  )
}
