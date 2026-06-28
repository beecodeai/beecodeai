/**
 * PermissionBlockView — 权限审批
 */
import { CheckCircle, Lock, XCircle } from 'lucide-react'
import { Button } from '@/components/ui'
import { cn } from '@/lib/utils'
import type { PermissionBlock } from '@/types/chat'
import { CollapsibleCard } from '../collapsible-card'

interface PermissionBlockViewProps {
  block: PermissionBlock
  expanded: boolean
  onToggle: () => void
  onApprove: () => void
  onDeny: () => void
}

export function PermissionBlockView({
  block,
  expanded,
  onToggle,
  onApprove,
  onDeny,
}: PermissionBlockViewProps) {
  const statusConfig =
    block.status === 'approved'
      ? { bg: 'bg-success/10', border: 'border-success/30', text: 'text-success' }
      : block.status === 'denied'
        ? { bg: 'bg-destructive/10', border: 'border-destructive/30', text: 'text-destructive' }
        : { bg: 'bg-primary/10', border: 'border-primary/30', text: 'text-primary' }

  return (
    <CollapsibleCard
      expanded={expanded}
      onToggle={onToggle}
      icon={<Lock size={14} className="text-primary shrink-0" />}
      title={block.displayName || block.description || '权限请求'}
      showDivider
      className={cn('border', statusConfig.bg, statusConfig.border)}
      headerClassName="hover:bg-black/5"
    >
      {block.description && <div className="text-foreground">{block.description}</div>}
      <div>
        <div className="font-medium text-foreground mb-1 text-[12px] uppercase tracking-wider">
          输入
        </div>
        <pre className="bg-muted rounded-lg p-2.5 overflow-auto max-h-40 font-mono text-foreground text-[12px] whitespace-pre-wrap break-words">
          {block.input}
        </pre>
      </div>
      {block.suggestions && (
        <div>
          <div className="font-medium text-foreground mb-1 text-[12px] uppercase tracking-wider">
            建议
          </div>
          <pre className="bg-muted rounded-lg p-2.5 overflow-auto max-h-20 font-mono text-foreground text-[12px] whitespace-pre-wrap break-words">
            {block.suggestions}
          </pre>
        </div>
      )}
      {block.status === 'pending' && (
        <div className="flex gap-2 mt-2">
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
            允许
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
