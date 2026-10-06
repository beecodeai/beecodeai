/**
 * 重命名电脑对话框
 *
 * 复用共享 TextEditDialog（顶部锚定、显式保存、失败就地提示）。
 */
import { TextEditDialog } from '@/components/text-edit-dialog'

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
  return (
    <TextEditDialog
      open={open}
      onOpenChange={onOpenChange}
      title="重命名电脑"
      label="显示名称"
      value={name}
      onSave={onSave}
    />
  )
}
