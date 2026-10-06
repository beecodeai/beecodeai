/**
 * TextEditDialog — 单行文本编辑对话框
 *
 * 用共享 Dialog（Radix）承载文本表单：位置锚在界面上部（覆盖默认垂直居中），
 * 避免软键盘弹起时遮挡输入框。只由明确的「保存」按钮提交，失败就地提示、不丢输入；
 * 关闭方式只有「取消」与「保存」（共享 DialogContent 已去掉右上角关闭、禁止点遮罩关闭）。
 *
 * 任务标题编辑、重命名电脑共用这一套交互。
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

interface TextEditDialogProps {
  open: boolean
  onOpenChange(open: boolean): void
  /** 对话框标题，如「重命名电脑」 */
  title: string
  /** 字段标签，如「显示名称」 */
  label: string
  /** 初始值；每次打开都从这里重新开始 */
  value: string
  placeholder?: string
  /** 返回可就地展示的人话错误；null 表示成功 */
  onSave(value: string): Promise<string | null>
}

export function TextEditDialog({
  open,
  onOpenChange,
  title,
  label,
  value,
  placeholder,
  onSave,
}: TextEditDialogProps) {
  const [draft, setDraft] = useState(value)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // 每次打开都从当前值重新开始，避免残留上一次的输入或错误
  useEffect(() => {
    if (!open) return
    setDraft(value)
    setError(null)
    setSaving(false)
  }, [open, value])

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
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <div className="mt-4">
          <div className="mb-2 block text-xs text-muted-foreground">
            {label}
            <span className="ml-0.5 text-destructive">*</span>
          </div>
          <Input
            aria-label={label}
            value={draft}
            autoFocus
            autoComplete="off"
            placeholder={placeholder}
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
