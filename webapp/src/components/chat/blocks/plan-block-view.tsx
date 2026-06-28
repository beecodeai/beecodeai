/**
 * PlanBlockView — 执行计划
 */
import { CheckCircle, ClipboardList, XCircle } from 'lucide-react'
import { Button } from '@/components/ui'
import { cn } from '@/lib/utils'
import type { PlanBlock } from '@/types/chat'
import { CollapsibleCard } from '../collapsible-card'

interface PlanBlockViewProps {
  block: PlanBlock
  expanded: boolean
  onToggle: () => void
  onApprove: () => void
  onDeny: () => void
}

export function PlanBlockView({
  block,
  expanded,
  onToggle,
  onApprove,
  onDeny,
}: PlanBlockViewProps) {
  const statusConfig =
    block.status === 'approved'
      ? { bg: 'bg-success/10', border: 'border-success/30', text: 'text-success', label: '已批准' }
      : block.status === 'denied'
        ? {
            bg: 'bg-destructive/10',
            border: 'border-destructive/30',
            text: 'text-destructive',
            label: '已拒绝',
          }
        : {
            bg: 'bg-primary/10',
            border: 'border-primary/30',
            text: 'text-primary',
            label: '待审批',
          }

  return (
    <CollapsibleCard
      expanded={expanded}
      onToggle={onToggle}
      icon={<ClipboardList size={14} className="text-primary shrink-0" />}
      title={block.plan.slice(0, 60).replace(/\n/g, ' ')}
      showDivider
      badge={
        <span
          className={cn(
            'px-2 py-0.5 rounded-full text-[12px] font-medium shrink-0',
            statusConfig.bg,
            statusConfig.text,
          )}
        >
          {statusConfig.label}
        </span>
      }
      className={cn('border', statusConfig.bg, statusConfig.border)}
      headerClassName="hover:bg-black/5"
    >
      <pre className="bg-muted rounded-lg p-2.5 overflow-auto max-h-60 font-mono text-foreground text-[12px] whitespace-pre-wrap">
        {block.plan}
      </pre>
      {block.status === 'pending' && (
        <div className="flex gap-2">
          <Button
            variant="primary"
            size="sm"
            className="bg-success hover:bg-success/90"
            onClick={(e) => {
              e.stopPropagation()
              onApprove()
            }}
          >
            <CheckCircle size={12} className="mr-1" />
            批准
          </Button>
          <Button
            variant="destructive"
            size="sm"
            onClick={(e) => {
              e.stopPropagation()
              onDeny()
            }}
          >
            <XCircle size={12} className="mr-1" />
            拒绝
          </Button>
        </div>
      )}
    </CollapsibleCard>
  )
}
