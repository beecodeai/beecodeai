/**
 * ChatBubble — 用户/助手气泡 + 6 种 ContentBlock 渲染器
 *
 * 设计原则：
 * - 用户消息：右对齐，primary 背景，白色文字
 * - 助手消息：左对齐，muted 背景，深色文字
 * - 各种 Block 使用 shadcn 语义 token，统一卡片风格
 */

import {
  AlertCircle,
  Bot,
  Brain,
  Check,
  CheckCircle,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  FilePen,
  FilePlus,
  FileText,
  FolderSearch,
  Globe,
  Lightbulb,
  Loader2,
  Lock,
  MessageSquare,
  RefreshCw,
  Terminal,
  TextSearch,
  Wrench,
  XCircle,
} from 'lucide-react'
import { useCallback, useState } from 'react'
import { toast } from 'sonner'
import { MarkdownRenderer } from '@/components/markdown/markdown-renderer'
import { Button } from '@/components/ui'
import { cn } from '@/lib/utils'
import type {
  AskUserQuestionBlock,
  ContentBlock,
  ElicitationBlock,
  EventBlock,
  PermissionBlock,
  PlanBlock,
  SubagentBlock,
  TextBlock,
  ThinkingBlock,
  ToolUseBlock,
} from '@/types/chat'
import { parseErrorMarker } from '@/utils/error-marker'
import { getToolSummary } from '@/utils/tool-summary'
import { BashToolView } from './bash-tool-view'
import { EditToolView, ReadToolView, WriteToolView } from './file-tool-views'
import { ImagePreviewModal } from './image-preview-modal'

function ToolIcon({ toolName, ...props }: { toolName: string; size?: number; className?: string }) {
  switch (toolName) {
    case 'Bash':
      return <Terminal {...props} />
    case 'Read':
      return <FileText {...props} />
    case 'Edit':
      return <FilePen {...props} />
    case 'Write':
      return <FilePlus {...props} />
    case 'Glob':
      return <FolderSearch {...props} />
    case 'Grep':
      return <TextSearch {...props} />
    case 'Agent':
      return <Brain {...props} />
    case 'WebSearch':
      return <Globe {...props} />
    case 'WebFetch':
      return <Globe {...props} />
    default:
      return <Wrench {...props} />
  }
}

// ---------------------------------------------------------------------------
// UserBubble — 右对齐，主色背景
// ---------------------------------------------------------------------------

interface UserBubbleProps {
  content: string
  imageUrls?: string[]
  sendStatus?: 'pending' | 'confirmed'
}

export function UserBubble({ content, imageUrls, sendStatus }: UserBubbleProps) {
  const [copied, setCopied] = useState(false)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const handleClosePreview = useCallback(() => setPreviewUrl(null), [])

  const handleCopy = () => {
    navigator.clipboard
      .writeText(content)
      .then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      })
      .catch((e) => {
        console.warn('[ChatBubble] clipboard write failed:', e)
        toast.error('复制失败')
      })
  }

  const hasImages = imageUrls && imageUrls.length > 0

  return (
    <div className="flex justify-end w-full min-w-0 group/bubble">
      <div className="w-full min-w-0">
        {hasImages && (
          <div className="flex gap-1.5 mb-1.5 overflow-x-auto justify-end">
            {imageUrls!.map((url, i) => (
              <button
                key={url}
                type="button"
                onClick={() => setPreviewUrl(url)}
                className="p-0 border-0 bg-transparent"
              >
                <img
                  src={url}
                  alt={`图片 ${i + 1}`}
                  className="w-20 h-20 object-cover rounded-xl shadow-sm cursor-pointer active:scale-95 transition-transform"
                />
              </button>
            ))}
          </div>
        )}
        {content && (
          <div className="bg-primary/10 text-foreground rounded-2xl rounded-br-md px-4 py-2.5 text-[16px] leading-[24px] whitespace-pre-wrap break-words">
            {content}
          </div>
        )}
        <div className="flex justify-end items-center gap-1.5 mt-1">
          {sendStatus === 'pending' && (
            <Loader2 className="w-3 h-3 text-primary-foreground/60 animate-spin" />
          )}
          {sendStatus === 'confirmed' && <Check className="w-3 h-3 text-primary-foreground/60" />}
          <span className="opacity-0 group-hover/bubble:opacity-100 transition-opacity">
            <button
              type="button"
              onClick={handleCopy}
              className="text-[12px] text-muted-foreground hover:text-foreground transition-colors px-1"
            >
              {copied ? '已复制' : '复制'}
            </button>
          </span>
        </div>
      </div>

      <ImagePreviewModal url={previewUrl} onClose={handleClosePreview} />
    </div>
  )
}

// ---------------------------------------------------------------------------
// AssistantBubble — 左对齐，浅色背景
// ---------------------------------------------------------------------------

interface AssistantBubbleProps {
  blocks: ContentBlock[]
  isStreaming?: boolean
  expandedBlocks: Set<string>
  onToggleExpand: (blockId: string) => void
  onApprove: (blockId: string) => void
  onDeny: (blockId: string) => void
  onApproveForQuestion: (blockId: string, answers: Record<string, string>) => void
  onElicitation: (blockId: string, response: string) => void
}

export function AssistantBubble({
  blocks,
  isStreaming,
  expandedBlocks,
  onToggleExpand,
  onApprove,
  onDeny,
  onApproveForQuestion,
  onElicitation,
}: AssistantBubbleProps) {
  return (
    <div className="flex justify-start w-full min-w-0">
      <div className="w-full min-w-0 space-y-2">
        {blocks.map((block) => (
          <BlockRenderer
            key={block.id}
            block={block}
            isStreaming={isStreaming}
            expanded={expandedBlocks.has(block.id)}
            onToggle={() => onToggleExpand(block.id)}
            onApprove={() => onApprove(block.id)}
            onDeny={() => onDeny(block.id)}
            onApproveForQuestion={(answers) => onApproveForQuestion(block.id, answers)}
            onElicitation={(response) => onElicitation(block.id, response)}
          />
        ))}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// EventBlockView — 事件消息（如"压缩上下文"）
// ---------------------------------------------------------------------------

function EventBlockView({ block }: { block: EventBlock }) {
  return (
    <div className="rounded-lg bg-white px-3 py-2 text-xs text-muted-foreground flex items-center gap-2">
      <Loader2 size={12} className="animate-spin" />
      <span>{block.content}</span>
    </div>
  )
}

// ---------------------------------------------------------------------------
// BlockRenderer — dispatcher
// ---------------------------------------------------------------------------

interface BlockRendererProps {
  block: ContentBlock
  isStreaming?: boolean
  expanded: boolean
  onToggle: () => void
  onApprove: () => void
  onDeny: () => void
  onApproveForQuestion: (answers: Record<string, string>) => void
  onElicitation: (response: string) => void
}

function BlockRenderer({
  block,
  isStreaming,
  expanded,
  onToggle,
  onApprove,
  onDeny,
  onApproveForQuestion,
  onElicitation,
}: BlockRendererProps) {
  switch (block.type) {
    case 'text':
      return (
        <TextBlockView
          block={block}
          isStreaming={isStreaming}
          expanded={expanded}
          onToggle={onToggle}
        />
      )
    case 'thinking':
      return <ThinkingBlockView block={block} expanded={expanded} onToggle={onToggle} />
    case 'tool_use':
      return <ToolUseBlockView block={block} expanded={expanded} onToggle={onToggle} />
    case 'plan':
      return (
        <PlanBlockView
          block={block}
          expanded={expanded}
          onToggle={onToggle}
          onApprove={onApprove}
          onDeny={onDeny}
        />
      )
    case 'permission':
      return (
        <PermissionBlockView
          block={block}
          expanded={expanded}
          onToggle={onToggle}
          onApprove={onApprove}
          onDeny={onDeny}
        />
      )
    case 'ask_user_question':
      return (
        <AskUserQuestionBlockView block={block} onApprove={onApproveForQuestion} onDeny={onDeny} />
      )
    case 'subagent':
      return <SubagentBlockView block={block} expanded={expanded} onToggle={onToggle} />
    case 'elicitation':
      return <ElicitationBlockView block={block} onRespond={onElicitation} />
    case 'event':
      return <EventBlockView block={block as EventBlock} />
    default:
      return null
  }
}

// ---------------------------------------------------------------------------
// TextBlockView — 助手文本消息
// ---------------------------------------------------------------------------

interface TextBlockViewProps {
  block: TextBlock
  isStreaming?: boolean
  expanded: boolean
  onToggle: () => void
}

function TextBlockView({ block, isStreaming, expanded, onToggle }: TextBlockViewProps) {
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
      <div className="rounded-xl overflow-hidden bg-white">
        <div
          role="button"
          tabIndex={0}
          onClick={onToggle}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              onToggle()
            }
          }}
          className="w-full flex items-center gap-2 px-3 py-2 text-xs hover:bg-muted/60 transition-colors cursor-pointer"
        >
          <MessageSquare size={14} className="text-muted-foreground shrink-0" />
          <span className="truncate text-foreground flex-1 text-left">
            {content.slice(0, 60).replace(/\n/g, ' ') || ' '}
          </span>
          <ChevronRight size={14} className="text-muted-foreground shrink-0" />
        </div>
      </div>
    )
  }

  return (
    <div className="rounded-xl overflow-hidden bg-white">
      <div
        role="button"
        tabIndex={0}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onToggle()
          }
        }}
        className="w-full flex items-center gap-2 px-3 py-2 text-xs hover:bg-muted/60 transition-colors cursor-pointer"
      >
        <MessageSquare size={14} className="text-muted-foreground shrink-0" />
        <span className="text-muted-foreground">消息内容</span>
        <ChevronDown size={14} className="text-muted-foreground shrink-0" />
      </div>
      <div className="px-4 py-3 text-[16px] leading-[24px]">
        <MarkdownRenderer content={content} isStreaming={isStreaming} enableMermaid={true} />
      </div>
    </div>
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
            刷新会话
          </Button>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// ThinkingBlockView — 思考过程（紧凑折叠设计）
// ---------------------------------------------------------------------------

interface ThinkingBlockViewProps {
  block: ThinkingBlock
  expanded: boolean
  onToggle: () => void
}

function ThinkingBlockView({ block, expanded, onToggle }: ThinkingBlockViewProps) {
  const preview = block.content.slice(0, 60).replace(/\n/g, ' ')
  return (
    <div className="rounded-xl overflow-hidden bg-white">
      <div
        role="button"
        tabIndex={0}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onToggle()
          }
        }}
        className="w-full flex items-center gap-2 px-3 py-2 text-xs hover:bg-muted/60 transition-colors cursor-pointer"
      >
        <Lightbulb size={14} className="text-amber-500 shrink-0" />
        {!expanded && preview && (
          <span className="truncate text-foreground flex-1 text-left">{preview}</span>
        )}
        {expanded && <span className="text-muted-foreground">思考过程</span>}
        {expanded ? (
          <ChevronDown size={14} className="text-muted-foreground shrink-0" />
        ) : (
          <ChevronRight size={14} className="text-muted-foreground shrink-0" />
        )}
      </div>
      {expanded && (
        <div className="px-3 pb-3 text-xs text-muted-foreground font-mono whitespace-pre-wrap break-words max-h-60 overflow-auto">
          {block.content}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// ToolUseBlockView — 工具调用（精致卡片）
// ---------------------------------------------------------------------------

interface ToolUseBlockViewProps {
  block: ToolUseBlock
  expanded: boolean
  onToggle: () => void
}

/**
 * 根据 isError + toolName 选择展开态视图：
 * - isError === true：保留 JSON 展示（红色边框）
 * - 成功且为 Read/Write/Edit/Bash：专用优化视图
 * - 其他：原始 JSON 展示
 */
function ToolUseBlockView({ block, expanded, onToggle }: ToolUseBlockViewProps) {
  const summary = getToolSummary(block.toolName, block.input)
  const isError = block.isError === true
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const handleClosePreview = useCallback(() => setPreviewUrl(null), [])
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
        return <BashToolView input={block.input} result={block.result} />
      default:
        return <ToolUseJSONFallback block={block} variant="default" />
    }
  }

  return (
    <div
      className={cn(
        'rounded-xl overflow-hidden border',
        isError ? 'border-destructive/40 bg-destructive/10' : 'border-border/60 bg-accent/30',
      )}
    >
      <div
        role="button"
        tabIndex={0}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onToggle()
          }
        }}
        className={cn(
          'w-full flex items-center gap-2 px-3 py-2 text-xs transition-colors cursor-pointer',
          isError ? 'hover:bg-destructive/10' : 'hover:bg-accent/50',
        )}
      >
        {block.isRunning ? (
          <Loader2 size={14} className="text-primary animate-spin shrink-0" />
        ) : (
          <ToolIcon
            toolName={block.toolName}
            size={14}
            className={isError ? 'text-destructive shrink-0' : 'text-success shrink-0'}
          />
        )}
        <span className="truncate text-foreground flex-1 text-left">{summary}</span>
        {hasImages && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              setPreviewUrl(block.imageUrls![0])
            }}
            className="p-0 border-0 bg-transparent"
          >
            <img
              src={block.imageUrls![0]}
              alt="预览"
              className="w-6 h-6 rounded object-cover shrink-0 cursor-pointer active:scale-95 transition-transform"
            />
          </button>
        )}
        {block.elapsedSeconds != null && block.isRunning && (
          <span className="text-[12px] text-muted-foreground tabular-nums">
            {block.elapsedSeconds}s
          </span>
        )}
        {expanded ? (
          <ChevronDown size={14} className="text-muted-foreground shrink-0" />
        ) : (
          <ChevronRight size={14} className="text-muted-foreground shrink-0" />
        )}
      </div>
      {expanded && (
        <div className="px-3.5 pb-3 space-y-2 text-xs border-t border-border/30">
          {renderExpandedContent()}
        </div>
      )}
      <ImagePreviewModal url={previewUrl} onClose={handleClosePreview} />
    </div>
  )
}

// 原始 JSON 展示回退（用于错误或非优化工具）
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

// ---------------------------------------------------------------------------
// PlanBlockView — 执行计划
// ---------------------------------------------------------------------------

interface PlanBlockViewProps {
  block: PlanBlock
  expanded: boolean
  onToggle: () => void
  onApprove: () => void
  onDeny: () => void
}

function PlanBlockView({ block, expanded, onToggle, onApprove, onDeny }: PlanBlockViewProps) {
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
    <div className={cn('rounded-xl overflow-hidden border', statusConfig.bg, statusConfig.border)}>
      <div
        role="button"
        tabIndex={0}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onToggle()
          }
        }}
        className="w-full flex items-center gap-2 px-3 py-2 text-xs hover:bg-black/5 transition-colors cursor-pointer"
      >
        <ClipboardList size={14} className="text-primary shrink-0" />
        <span className="truncate text-foreground flex-1 text-left">
          {block.plan.slice(0, 60).replace(/\n/g, ' ')}
        </span>
        <span
          className={cn(
            'px-2 py-0.5 rounded-full text-[12px] font-medium shrink-0',
            statusConfig.bg,
            statusConfig.text,
          )}
        >
          {statusConfig.label}
        </span>
        {expanded ? (
          <ChevronDown size={14} className="text-muted-foreground shrink-0" />
        ) : (
          <ChevronRight size={14} className="text-muted-foreground shrink-0" />
        )}
      </div>
      {expanded && (
        <div className="px-3.5 pb-3 space-y-2 text-xs border-t border-border/30">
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
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// PermissionBlockView — 权限审批
// ---------------------------------------------------------------------------

interface PermissionBlockViewProps {
  block: PermissionBlock
  expanded: boolean
  onToggle: () => void
  onApprove: () => void
  onDeny: () => void
}

function PermissionBlockView({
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
    <div className={cn('rounded-xl overflow-hidden border', statusConfig.bg, statusConfig.border)}>
      <div
        role="button"
        tabIndex={0}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onToggle()
          }
        }}
        className="w-full flex items-center gap-2 px-3 py-2 text-xs hover:bg-black/5 transition-colors cursor-pointer"
      >
        <Lock size={14} className="text-primary shrink-0" />
        <span className="truncate text-foreground flex-1 text-left">
          {block.displayName || block.description || '权限请求'}
        </span>
        {expanded ? (
          <ChevronDown size={14} className="text-muted-foreground shrink-0" />
        ) : (
          <ChevronRight size={14} className="text-muted-foreground shrink-0" />
        )}
      </div>
      {expanded && (
        <div className="px-3.5 pb-3 space-y-2 text-xs border-t border-border/30">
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
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// SubagentBlockView — 子代理（由 tool_use(Agent) 驱动）
// ---------------------------------------------------------------------------

interface SubagentBlockViewProps {
  block: SubagentBlock
  expanded: boolean
  onToggle: () => void
}

function SubagentBlockView({ block, expanded, onToggle }: SubagentBlockViewProps) {
  const statusConfig =
    block.status === 'running'
      ? { bg: 'bg-success/10', border: 'border-success/30', text: 'text-success' }
      : block.status === 'completed'
        ? { bg: 'bg-success/10', border: 'border-success/30', text: 'text-success' }
        : block.status === 'failed'
          ? { bg: 'bg-destructive/10', border: 'border-destructive/30', text: 'text-destructive' }
          : { bg: 'bg-muted', border: 'border-border', text: 'text-muted-foreground' }

  return (
    <div className={cn('rounded-xl overflow-hidden border', statusConfig.bg, statusConfig.border)}>
      <div
        role="button"
        tabIndex={0}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onToggle()
          }
        }}
        className="w-full flex items-center gap-2 px-3 py-2 text-xs hover:bg-black/5 transition-colors cursor-pointer"
      >
        <Bot size={14} className="text-muted-foreground shrink-0" />
        <span className="truncate text-foreground flex-1 text-left">
          {block.status === 'completed' && block.summary ? block.summary : block.description}
        </span>
        {block.status === 'running' && (
          <Loader2 size={12} className="animate-spin text-primary shrink-0" />
        )}
        {expanded ? (
          <ChevronDown size={14} className="text-muted-foreground shrink-0" />
        ) : (
          <ChevronRight size={14} className="text-muted-foreground shrink-0" />
        )}
      </div>
      {expanded && (
        <>
          {/* Progress bar for running state */}
          {block.status === 'running' && (
            <div className="h-0.5 bg-border">
              <div
                className="h-full bg-primary animate-pulse rounded-full"
                style={{ width: '60%' }}
              />
            </div>
          )}
          {/* Completed summary */}
          {block.status === 'completed' && block.summary && (
            <div className="px-3.5 pb-2 text-xs text-muted-foreground truncate">
              {block.summary}
            </div>
          )}
          {/* Usage stats */}
          {block.usage && (
            <div className="px-3.5 pb-2 text-xs text-muted-foreground flex gap-3">
              <span>{block.usage.totalTokens} tokens</span>
              <span>{block.usage.toolUses} 工具</span>
              <span>{(block.usage.durationMs / 1000).toFixed(1)}s</span>
            </div>
          )}
          {/* Subagent messages */}
          {block.blocks.length > 0 && (
            <div className="px-3.5 pb-2 space-y-1.5 border-t border-border/30 pt-2">
              {block.blocks.map((subBlock) => (
                <div key={subBlock.id} className="text-xs">
                  {subBlock.type === 'text' && (
                    <div className="bg-muted/50 rounded-lg px-2.5 py-1.5 whitespace-pre-wrap break-words text-foreground">
                      {subBlock.content}
                    </div>
                  )}
                  {subBlock.type === 'thinking' && (
                    <div className="bg-muted/30 rounded-lg px-2.5 py-1.5 italic text-muted-foreground/70 whitespace-pre-wrap break-words">
                      {(subBlock as import('@/types/chat').ThinkingBlock).content.slice(0, 200)}
                      {(subBlock as import('@/types/chat').ThinkingBlock).content.length > 200 &&
                        '...'}
                    </div>
                  )}
                  {subBlock.type === 'tool_use' &&
                    (() => {
                      const tb = subBlock as ToolUseBlock
                      return (
                        <div className="flex items-center gap-1.5 text-muted-foreground">
                          <ToolIcon toolName={tb.toolName} size={12} className="shrink-0" />
                          <span className="font-medium text-foreground">{tb.toolName}</span>
                          <span className="truncate">{getToolSummary(tb.toolName, tb.input)}</span>
                        </div>
                      )
                    })()}
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// AskUserQuestionBlockView — agent 向用户提问（选择题 UI）
// ---------------------------------------------------------------------------

interface AskUserQuestionBlockViewProps {
  block: AskUserQuestionBlock
  onApprove: (answers: Record<string, string>) => void
  onDeny: () => void
}

function AskUserQuestionBlockView({ block, onApprove, onDeny }: AskUserQuestionBlockViewProps) {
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

// ---------------------------------------------------------------------------
// ElicitationBlockView — 追问/澄清
// ---------------------------------------------------------------------------

interface ElicitationBlockViewProps {
  block: ElicitationBlock
  onRespond: (response: string) => void
}

function ElicitationBlockView({ block, onRespond }: ElicitationBlockViewProps) {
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
