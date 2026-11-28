/**
 * 错误详情弹层（安装失败 / 登录失败共用）。
 *
 * 只负责「把原始错误摆出来 + 复制」：标题、说明前缀、复制抬头由调用方给，
 * 内边距、预览行数、展开、复制交互都是同一套，避免两处漂移。
 */
import { useState } from 'react'
import { Button } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import { useClipboard } from '@/hooks/use-clipboard'

/** 详情弹层默认只渲染的预览行数；超出部分点「展开全部」查看。 */
export const DETAIL_PREVIEW_LINES = 20

interface ErrorDetailModalProps {
  open: boolean
  onClose(): void
  /** 弹层标题，如「安装失败详情」「登录失败详情」 */
  title: string
  /** 标题下的一句说明：调用方自己拼「对象 · 原因」 */
  description: string
  /** 原始错误正文（默认展示前 20 行，可展开全部） */
  detail: string
  /** 点「复制详情」时写进剪贴板的内容，由调用方拼成自包含文本 */
  copyText: string
}

export function ErrorDetailModal({
  open,
  onClose,
  title,
  description,
  detail,
  copyText,
}: ErrorDetailModalProps) {
  const { copy, copied } = useClipboard()
  const [expanded, setExpanded] = useState(false)
  const lines = detail.split('\n')
  const preview = expanded ? lines : lines.slice(0, DETAIL_PREVIEW_LINES)
  const hiddenCount = Math.max(lines.length - DETAIL_PREVIEW_LINES, 0)

  return (
    <Modal
      open={open}
      onOpenChange={(value) => (!value ? onClose() : undefined)}
      variant="content"
      fitContent
      title={title}
      description={description}
      bodyClassName="px-0 py-0"
      footer={
        <Button variant="primary" size="lg" onClick={() => void copy(copyText)}>
          {copied ? '已复制' : '复制详情'}
        </Button>
      }
    >
      <div className="min-h-0 flex-1 space-y-3 overflow-auto px-6 pt-4 pb-6">
        <pre
          data-testid="error-detail-modal"
          className="select-text whitespace-pre-wrap break-all rounded-lg bg-muted p-3 font-mono text-xs leading-5"
        >
          {preview.join('\n')}
        </pre>
        {!expanded && hiddenCount > 0 && (
          <button
            type="button"
            className="w-full text-center text-xs text-muted-foreground underline"
            onClick={() => setExpanded(true)}
          >
            展开全部（共 {lines.length} 行）
          </button>
        )}
      </div>
    </Modal>
  )
}
