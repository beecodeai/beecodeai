/**
 * TemporaryCredentialSheet — 添加临时凭证底部弹层
 *
 * 两步：选来源（选择文件 / 粘贴文本）→ 粘贴表单（仅一个 Textarea）。
 * 粘贴无文件名输入，固定 Credential.txt；内容原样保留不 trim，trim 只用于判空禁用。
 * 同一弹层内切换视图，不叠层。
 */

import { FileUp, StickyNote } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button, Textarea } from '@/components/ui'
import { MAX_CREDENTIAL_FILE_BYTES } from '@/utils/credential-files'

export const PASTE_CREDENTIAL_NAME = 'Credential.txt'

type View = 'choose' | 'paste'

interface TemporaryCredentialSheetProps {
  visible: boolean
  /** 选择文件：关闭弹层并拉起系统文件选择 */
  onPickFile: () => void
  /** 粘贴文本确认：content 为原样粘贴内容，调用方负责暂存 */
  onPasteConfirm: (content: string) => void
  onClose: () => void
}

export function TemporaryCredentialSheet({
  visible,
  onPickFile,
  onPasteConfirm,
  onClose,
}: TemporaryCredentialSheetProps) {
  const [view, setView] = useState<View>('choose')
  const [text, setText] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (visible) {
      document.body.style.overflow = 'hidden'
      setView('choose')
      setText('')
    } else {
      document.body.style.overflow = ''
    }
    return () => {
      document.body.style.overflow = ''
    }
  }, [visible])

  useEffect(() => {
    if (visible && view === 'paste') textareaRef.current?.focus()
  }, [visible, view])

  const isEmpty = text.trim() === ''
  const isOversized = new TextEncoder().encode(text).length > MAX_CREDENTIAL_FILE_BYTES

  const handleConfirm = useCallback(() => {
    if (isEmpty || isOversized) return
    onPasteConfirm(text)
    onClose()
  }, [isEmpty, isOversized, onPasteConfirm, onClose, text])

  if (!visible) return null

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label="添加临时凭证"
      className="pointer-events-auto fixed left-0 right-0 top-0 z-[60] bg-black/40 h-[var(--app-height,100%)]"
      onClick={onClose}
    >
      <div
        className="absolute bottom-0 left-0 right-0 bg-background rounded-t-2xl min-h-[40%] max-h-[70%] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex justify-center pt-2 pb-1 shrink-0">
          <div className="w-10 h-1 rounded-full bg-muted-foreground/30" />
        </div>

        <div className="px-4 py-3 shrink-0">
          <h3 className="text-[17px] font-semibold text-foreground text-center">
            {view === 'choose' ? '添加临时凭证' : '添加临时凭证 · 粘贴文本'}
          </h3>
          {view === 'choose' && (
            <p className="mt-1.5 text-center text-[13px] leading-[18px] text-muted-foreground">
              仅本任务可用，任务关闭后自动删除
            </p>
          )}
        </div>

        <div className="overflow-auto flex-1 px-4 pb-2">
          {view === 'choose' ? (
            <div className="flex flex-col gap-2">
              <button
                type="button"
                className="flex w-full items-center gap-3 rounded-xl border border-primary/30 bg-primary/5 px-4 py-3 text-left active:scale-[0.99]"
                onClick={onPickFile}
              >
                <FileUp size={20} className="shrink-0" />
                <span className="min-w-0 flex-1">
                  <span className="block text-[16px] font-medium text-foreground">选择文件</span>
                  <span className="mt-0.5 block text-[13px] leading-[18px] text-muted-foreground">
                    从本地文件创建
                  </span>
                </span>
              </button>
              <button
                type="button"
                className="flex w-full items-center gap-3 rounded-xl border border-border px-4 py-3 text-left active:scale-[0.99]"
                onClick={() => setView('paste')}
              >
                <StickyNote size={20} className="shrink-0" />
                <span className="min-w-0 flex-1">
                  <span className="block text-[16px] font-medium text-foreground">粘贴文本</span>
                  <span className="mt-0.5 block text-[13px] leading-[18px] text-muted-foreground">
                    粘贴 token 等文本内容
                  </span>
                </span>
              </button>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              <Textarea
                ref={textareaRef}
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder="粘贴内容..."
                className="min-h-[160px] font-mono text-xs resize-none"
                aria-label="粘贴内容"
              />
              {isOversized && (
                <p className="text-[13px] text-destructive" role="alert">
                  内容超过 100 KiB 上限
                </p>
              )}
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="lg"
                  className="flex-1"
                  onClick={() => setView('choose')}
                >
                  返回
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  size="lg"
                  className="flex-1"
                  disabled={isEmpty || isOversized}
                  onClick={handleConfirm}
                >
                  添加
                </Button>
              </div>
            </div>
          )}
        </div>

        <div className="shrink-0" style={{ paddingBottom: 'max(var(--safe-area-bottom), 0px)' }} />
      </div>
    </div>,
    document.body,
  )
}
