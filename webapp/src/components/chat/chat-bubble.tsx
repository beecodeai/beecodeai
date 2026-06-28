/**
 * ChatBubble — 用户/助手气泡
 *
 * 设计原则：
 * - 用户消息：右对齐，primary 背景，白色文字
 * - 助手消息：左对齐，muted 背景，深色文字
 * - 各种 Block 渲染器拆分到 blocks/ 目录
 */
import { Check, Loader2 } from 'lucide-react'
import { useCallback, useState } from 'react'
import { toast } from 'sonner'
import type { ContentBlock } from '@/types/chat'
import { BlockRenderer } from './blocks/block-renderer'
import { ImagePreviewModal } from './image-preview-modal'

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
