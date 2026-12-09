/**
 * 编辑器工具行：图片 / 文件 / 凭证 / 代码库 / 截图按钮 + 右侧 children（发送）。
 *
 * 只负责展示与回调；凭证候选、代码库列表由 TaskMessageEditor 持有。
 */
import { ImagePlus, KeyRound, Library, Paperclip } from 'lucide-react'
import type { ReactNode } from 'react'
import { ImageAnnotateIcon } from './image-annotate-icon'

export function TaskMessageEditorActionBar({
  leadingActions,
  disabled,
  showCredential,
  onPickImage,
  onPickFile,
  onOpenCredentialPicker,
  onOpenRepoPicker,
  onScreenshot,
  annotating,
  children,
}: {
  leadingActions?: ReactNode
  disabled: boolean
  showCredential: boolean
  onPickImage: () => void
  onPickFile: () => void
  onOpenCredentialPicker: () => void
  onOpenRepoPicker: () => void
  onScreenshot?: () => void
  annotating: boolean
  children?: ReactNode
}) {
  return (
    <div className="flex items-center justify-between pt-1 pb-1">
      <div className="flex items-center gap-3">
        {leadingActions}
        <button
          type="button"
          onClick={onPickImage}
          disabled={disabled}
          className="inline-flex items-center justify-center w-9 h-9 rounded-full text-[#999] hover:text-[#333] hover:bg-[#F5F5F5] active:scale-95 transition-all disabled:opacity-50"
          title="添加图片"
        >
          <ImagePlus size={20} />
        </button>
        <button
          type="button"
          onClick={onPickFile}
          disabled={disabled}
          className="inline-flex items-center justify-center w-9 h-9 rounded-full text-[#999] hover:text-[#333] hover:bg-[#F5F5F5] active:scale-95 transition-all disabled:opacity-50"
          title="添加文件"
        >
          <Paperclip size={20} />
        </button>
        {showCredential && (
          <button
            type="button"
            onClick={onOpenCredentialPicker}
            disabled={disabled}
            className="inline-flex items-center justify-center w-9 h-9 rounded-full text-[#999] hover:text-[#333] hover:bg-[#F5F5F5] active:scale-95 transition-all disabled:opacity-50"
            title="引用凭证"
          >
            <KeyRound size={20} />
          </button>
        )}
        <button
          type="button"
          onClick={onOpenRepoPicker}
          disabled={disabled}
          className="inline-flex items-center justify-center w-9 h-9 rounded-full text-[#999] hover:text-[#333] hover:bg-[#F5F5F5] active:scale-95 transition-all disabled:opacity-50"
          title="引用代码库"
        >
          <Library size={20} />
        </button>
        {onScreenshot && (
          <button
            type="button"
            // 不抢焦点：编辑器一旦失焦，键盘会收、内容区跟着长高，
            // 而截图用的 rect 是点击那一刻量的 —— 量的是矮布局、截的是高布局就会裁错。
            // 撤销 / 完成 / 关闭同一条处理。
            onMouseDown={(event) => event.preventDefault()}
            onClick={onScreenshot}
            disabled={disabled || annotating}
            className="inline-flex items-center justify-center w-9 h-9 rounded-full text-[#999] hover:text-[#333] hover:bg-[#F5F5F5] active:scale-95 transition-all disabled:opacity-50"
            title="图片标注"
          >
            <ImageAnnotateIcon size={22} />
          </button>
        )}
      </div>
      {children}
    </div>
  )
}
