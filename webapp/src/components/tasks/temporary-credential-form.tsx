/**
 * TemporaryCredentialForm — 添加临时凭证表单
 *
 * 单屏：上传文件（选中即暂存草稿）+ 粘贴文本（确认后暂存草稿）。
 * 粘贴无文件名输入，固定展示名 临时凭证.txt；Agent 落盘名由 Server 统一生成（tmp-credential.<后缀>）。
 * 内容原样保留不 trim，trim 只用于判空禁用。
 */

import { FileUp } from 'lucide-react'
import { useCallback, useState } from 'react'
import { Button } from '@/components/ui'
import { MAX_CREDENTIAL_FILE_BYTES } from '@/utils/credential-files'

export const PASTE_CREDENTIAL_NAME = '临时凭证.txt'

interface TemporaryCredentialFormProps {
  /** 选择文件：拉起系统文件选择（选中即暂存，无二次确认） */
  onPickFile: () => void
  /** 粘贴文本确认：content 为原样粘贴内容，调用方负责暂存 */
  onPasteConfirm: (content: string) => void
}

export function TemporaryCredentialForm({
  onPickFile,
  onPasteConfirm,
}: TemporaryCredentialFormProps) {
  const [text, setText] = useState('')

  const isEmpty = text.trim() === ''
  const isOversized = new TextEncoder().encode(text).length > MAX_CREDENTIAL_FILE_BYTES

  const handleConfirm = useCallback(() => {
    if (isEmpty || isOversized) return
    onPasteConfirm(text)
    setText('')
  }, [isEmpty, isOversized, onPasteConfirm, text])

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 px-4 pt-3 pb-4">
      <p className="text-center text-[13px] text-muted-foreground">
        仅本任务可用，任务关闭后自动删除
      </p>
      <button
        type="button"
        onClick={onPickFile}
        className="flex h-11 w-full shrink-0 items-center justify-center gap-2 rounded-xl border border-border bg-background text-[15px] font-medium text-foreground transition-colors active:bg-muted"
      >
        <FileUp size={18} />
        选择文件
      </button>

      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="或输入/粘贴内容..."
        aria-label="粘贴内容"
        rows={4}
        className="min-h-[88px] w-full flex-1 resize-none rounded-xl border border-input bg-background px-3 py-2.5 text-[15px] leading-[22px] text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-primary"
      />

      {isOversized && (
        <p className="text-[13px] text-destructive" role="alert">
          内容超过 100 KiB 上限
        </p>
      )}

      <Button
        type="button"
        variant="primary"
        size="lg"
        className="w-full shrink-0"
        disabled={isEmpty || isOversized}
        onClick={handleConfirm}
      >
        添加
      </Button>
    </div>
  )
}
