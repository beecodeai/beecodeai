/**
 * 标注页的操作行：左侧提示 / 撤销，右侧「完成」。
 *
 * 任务评论把它放在输入卡的头部行里，创建任务层把它放在整屏标注页的底部。
 * 两处只有外壳不同：提示文案、按钮状态、「有没有笔画」的判据共用这一份。
 */
import { Undo2 } from 'lucide-react'
import { useDesktopZoomControls } from '@/hooks/use-media-query'

interface Props {
  /** 当前笔画数；0 时左侧显示操作提示 */
  strokes: number
  saving: boolean
  onUndo: () => void
  onDone: () => void
}

export function ImageAnnotationActions({ strokes, saving, onUndo, onDone }: Props) {
  const desktopZoomControls = useDesktopZoomControls()
  return (
    <div className="flex w-full items-center justify-between gap-3">
      {strokes === 0 ? (
        <span className="min-w-0 flex-1 truncate text-[14px] text-[#8A9199]">
          {desktopZoomControls
            ? '滚轮缩放 · 按住空格拖动平移 · 拖动标注'
            : '单指圈画标注，双指缩放移动'}
        </span>
      ) : (
        <button
          type="button"
          // 不抢焦点：否则点撤销会按浏览器默认失焦、把键盘收起来
          onMouseDown={(event) => event.preventDefault()}
          onClick={onUndo}
          disabled={saving}
          className="flex min-h-8 shrink-0 items-center gap-1.5 text-[15px] text-[#333] disabled:opacity-40"
        >
          <Undo2 size={18} />
          撤销
        </button>
      )}
      <button
        type="button"
        onMouseDown={(event) => event.preventDefault()}
        onClick={onDone}
        disabled={saving}
        className="shrink-0 rounded-full bg-[#1976d2] px-4 py-2 text-[15px] font-medium text-white disabled:opacity-60"
      >
        {saving ? '保存中…' : '完成'}
      </button>
    </div>
  )
}
