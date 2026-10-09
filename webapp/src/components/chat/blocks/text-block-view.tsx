/**
 * TextBlockView — 助手文本消息
 *
 * 支持错误标记前置检查和折叠/展开。
 */
import { AlertCircle, MessageSquare, RefreshCw } from 'lucide-react'
import { MarkdownRenderer } from '@/components/markdown/markdown-renderer'
import { Button } from '@/components/ui'
import type { TextBlock } from '@/types/chat'
import { parseErrorMarker } from '@/utils/error-marker'
import { CollapsibleCard } from '../collapsible-card'

interface TextBlockViewProps {
  block: TextBlock
  isStreaming?: boolean
  expanded: boolean
  onToggle: () => void
}

export function TextBlockView({ block, isStreaming, expanded, onToggle }: TextBlockViewProps) {
  const content = block.content

  // 错误标记前置检查：以 *[...]* 格式挂载的错误信息差异化渲染
  const errorMarker = parseErrorMarker(content)
  if (errorMarker.isError) {
    return (
      <ErrorMarkerView
        message={errorMarker.message}
        offerRefresh={errorMarker.offerRefresh}
        onRefresh={() => {
          /* no-op */
        }}
      />
    )
  }

  if (!expanded) {
    return (
      <CollapsibleCard
        expanded={false}
        onToggle={onToggle}
        icon={<MessageSquare size={14} className="text-muted-foreground shrink-0" />}
        title={content.slice(0, 60).replace(/\n/g, ' ') || ' '}
      />
    )
  }

  return (
    <CollapsibleCard
      expanded={true}
      onToggle={onToggle}
      icon={<MessageSquare size={14} className="text-muted-foreground shrink-0" />}
      title={content.slice(0, 60).replace(/\n/g, ' ') || ' '}
      expandedTitle={<span className="text-muted-foreground">消息内容</span>}
    >
      <div className="px-1 py-1 text-[16px] leading-[24px]">
        {/*
          会话详情页一切从简：只特殊处理图片和文本，其余（视频 / 音频 / HTML / PDF / 文件）
          一律按文件处理，不加播放器或专用查看器。不要在这里加回预览。
        */}
        <MarkdownRenderer
          content={content}
          isStreaming={isStreaming}
          readonly
          fileAttachmentMode="download"
        />
      </div>
    </CollapsibleCard>
  )
}

// ---------------------------------------------------------------------------
// ErrorMarkerView — 错误标记差异化渲染（red/orange 风格）
// ---------------------------------------------------------------------------

interface ErrorMarkerViewProps {
  message: string
  offerRefresh: boolean
  onRefresh: () => void
}

function ErrorMarkerView({ message, offerRefresh, onRefresh }: ErrorMarkerViewProps) {
  return (
    <div className="rounded-xl border border-destructive/40 bg-destructive/10 px-3.5 py-3 text-sm">
      <div className="flex items-start gap-2.5">
        <AlertCircle size={15} className="text-destructive shrink-0 mt-0.5" />
        <span className="text-destructive/90 flex-1 break-words">{message}</span>
      </div>
      {offerRefresh && (
        <div className="mt-2.5 ml-6">
          <Button
            variant="outline"
            size="sm"
            className="h-7 text-xs border-destructive/40 text-destructive hover:bg-destructive/10 hover:border-destructive/60"
            onClick={onRefresh}
          >
            <RefreshCw size={11} className="mr-1.5" />
            刷新对话
          </Button>
        </div>
      )}
    </div>
  )
}
