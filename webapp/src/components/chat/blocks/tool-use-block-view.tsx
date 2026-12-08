/**
 * ToolUseBlockView — 工具调用（精致卡片）
 *
 * 根据 isError + toolName 选择展开态视图：
 * - isError === true：保留 JSON 展示（红色边框）
 * - 成功且为 Read/Write/Edit/Bash：专用优化视图
 * - 其他：原始 JSON 展示
 */
import { Loader2 } from 'lucide-react'
import { useCallback, useState } from 'react'
import { AttachmentPreviewDialog } from '@/components/attachment-preview/attachment-preview-dialog'
import type { AttachmentPreviewTarget } from '@/components/attachment-preview/types'
import { BashToolView } from '@/components/chat/bash-tool-view'
import { EditToolView, ReadToolView, WriteToolView } from '@/components/chat/file-tool-views'
import { RunCodeToolView } from '@/components/chat/run-code-tool-view'
import { cn } from '@/lib/utils'
import type { ToolUseBlock } from '@/types/chat'
import { getToolSummary } from '@/utils/tool-summary'
import { CollapsibleCard } from '../collapsible-card'
import { ToolIcon } from '../tool-icon'

interface ToolUseBlockViewProps {
  block: ToolUseBlock
  expanded: boolean
  onToggle: () => void
}

export function ToolUseBlockView({ block, expanded, onToggle }: ToolUseBlockViewProps) {
  const summary = getToolSummary(block.toolName, block.input)
  // 转后台（promoted）是正常流程：结构化状态优先，它不是失败也不是成功。
  const isBackgroundRunning = block.toolStatus === 'running'
  const isError = block.isError === true && !isBackgroundRunning
  const [preview, setPreview] = useState<AttachmentPreviewTarget | null>(null)
  const handleClosePreview = useCallback(() => setPreview(null), [])
  const hasImages = block.imageUrls && block.imageUrls.length > 0

  const renderExpandedContent = () => {
    if (isError) {
      return <ToolUseJSONFallback block={block} variant="error" />
    }
    switch (block.toolName) {
      case 'Read':
        return (
          <ReadToolView input={block.input} result={block.result} imageUrls={block.imageUrls} />
        )
      case 'Write':
        return <WriteToolView input={block.input} />
      case 'Edit':
        return <EditToolView input={block.input} />
      case 'Bash':
        return (
          <>
            {isBackgroundRunning && (
              <div className="mb-2 text-xs text-muted-foreground">
                后台运行中，命令结束后会提示退出码
              </div>
            )}
            <BashToolView input={block.input} result={block.result} />
          </>
        )
      case 'run_code':
        return <RunCodeToolView input={block.input} result={block.result} />
      case 'codemode':
        return (
          <RunCodeToolView
            input={block.input}
            result={block.result}
            filename="codemode.js"
            lang="javascript"
          />
        )
      default:
        return <ToolUseJSONFallback block={block} variant="default" />
    }
  }

  const badge = hasImages ? (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation()
        setPreview({ kind: 'image', url: block.imageUrls![0], alt: '预览' })
      }}
      className="p-0 border-0 bg-transparent"
    >
      <img
        src={block.imageUrls![0]}
        alt="预览"
        className="w-6 h-6 rounded object-cover shrink-0 cursor-pointer active:scale-95 transition-transform"
      />
    </button>
  ) : undefined

  const icon =
    block.isRunning || isBackgroundRunning ? (
      <Loader2 size={14} className="text-primary animate-spin shrink-0" />
    ) : (
      <ToolIcon
        toolName={block.toolName}
        size={14}
        className={isError ? 'text-destructive shrink-0' : 'text-success shrink-0'}
      />
    )

  return (
    <>
      <CollapsibleCard
        expanded={expanded}
        onToggle={onToggle}
        icon={icon}
        title={summary}
        badge={badge}
        isError={isError}
        showDivider
        className={cn(
          isError
            ? 'border border-destructive/40 bg-destructive/10'
            : isBackgroundRunning
              ? 'border border-primary/30 bg-primary/5'
              : 'border border-border/60 bg-accent/30',
        )}
        headerClassName={cn(
          isError
            ? 'hover:bg-destructive/10'
            : isBackgroundRunning
              ? 'hover:bg-primary/10'
              : 'hover:bg-accent/50',
        )}
      >
        {renderExpandedContent()}
      </CollapsibleCard>
      <AttachmentPreviewDialog target={preview} onClose={handleClosePreview} />
    </>
  )
}

// ---------------------------------------------------------------------------
// ToolUseJSONFallback — 原始 JSON 展示（用于错误或非优化工具）
// ---------------------------------------------------------------------------

function ToolUseJSONFallback({
  block,
  variant,
}: {
  block: ToolUseBlock
  variant: 'default' | 'error'
}) {
  return (
    <>
      <div
        className={cn(
          'font-medium text-[12px] tracking-wider',
          variant === 'error' ? 'text-destructive' : 'text-muted-foreground',
        )}
      >
        {block.toolName}
      </div>
      <div>
        <div
          className={cn(
            'font-medium mb-1 text-[12px] uppercase tracking-wider',
            variant === 'error' ? 'text-destructive' : 'text-foreground',
          )}
        >
          参数
        </div>
        <pre
          className={cn(
            'rounded-lg p-2.5 overflow-auto max-h-40 font-mono text-[12px] whitespace-pre-wrap break-words',
            variant === 'error'
              ? 'bg-destructive/10 text-destructive/90'
              : 'bg-muted text-foreground',
          )}
        >
          {block.input || '(empty)'}
        </pre>
      </div>
      {block.result !== undefined && (
        <div>
          <div
            className={cn(
              'font-medium mb-1 text-[12px] uppercase tracking-wider',
              variant === 'error' ? 'text-destructive' : 'text-foreground',
            )}
          >
            结果
          </div>
          <pre
            className={cn(
              'rounded-lg p-2.5 overflow-auto max-h-40 font-mono text-[12px] whitespace-pre-wrap break-words',
              variant === 'error'
                ? 'bg-destructive/10 text-destructive/90'
                : 'bg-muted text-foreground',
            )}
          >
            {block.result}
          </pre>
        </div>
      )}
    </>
  )
}
