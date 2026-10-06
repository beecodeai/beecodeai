/**
 * 重命名电脑对话框
 *
 * 用现有 Dialog（Radix）承载文本表单：位置锚在界面上部（覆盖默认垂直居中），
 * 避免软键盘弹起时遮挡输入框。只由明确的保存按钮提交，失败就地提示、不丢输入。
 */

import { Loader2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
} from '@/components/ui'

export function RenameDialog({
  open,
  onOpenChange,
  name,
  onSave,
}: {
  open: boolean
  onOpenChange(open: boolean): void
  name: string
  /** 返回可就地展示的人话错误；null 表示成功 */
  onSave(value: string): Promise<string | null>
}) {
  const [draft, setDraft] = useState(name)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // 每次打开都从当前名称重新开始，避免残留上一次的输入或错误
  useEffect(() => {
    if (!open) return
    setDraft(name)
    setError(null)
    setSaving(false)
  }, [open, name])

  async function submit(): Promise<void> {
    const trimmed = draft.trim()
    if (!trimmed || saving) return
    setSaving(true)
    setError(null)
    try {
      const message = await onSave(trimmed)
      if (message) {
        setError(message)
        return
      }
      onOpenChange(false)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!saving) onOpenChange(next)
      }}
    >
      {/* 文本表单锚在界面上部：软键盘弹起时输入框不被遮挡 */}
      <DialogContent className="top-[12%] translate-y-0" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>重命名电脑</DialogTitle>
        </DialogHeader>
        <div className="mt-4">
          <div className="mb-2 block text-xs text-muted-foreground">
            显示名称<span className="ml-0.5 text-destructive">*</span>
          </div>
          <Input
            aria-label="显示名称"
            value={draft}
            autoFocus
            autoComplete="off"
            error={error ?? undefined}
            onChange={(event) => setDraft(event.target.value)}
            onFocus={(event) => event.target.select()}
          />
        </div>
        <DialogFooter className="mt-4 gap-2">
          <Button variant="outline" size="lg" disabled={saving} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            variant="primary"
            size="lg"
            disabled={!draft.trim() || saving}
            onClick={() => void submit()}
          >
            {saving && <Loader2 size={16} className="mr-1.5 animate-spin" />}
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
