import { Download } from 'lucide-react'
import { useActionSheetStore } from '@/components/attachment-preview/action-sheet-store'

/**
 * 下载入口行：整行可点，弹出操作面板（下载 / 复制链接），下载仍走 App 统一下载通道。
 * `sublabel` 是界面上的文件名说明，`filename` 是交给下载通道的实际文件名（含 buildId）。
 */
export function DownloadRow({
  label,
  sublabel,
  url,
  filename,
}: {
  label: string
  sublabel: string
  url: string
  filename: string
}) {
  const requestActionSheet = useActionSheetStore((state) => state.request)
  return (
    <li>
      <button
        type="button"
        className="flex w-full items-center gap-3 px-4 py-3.5 text-left active:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] focus-visible:ring-inset"
        onClick={(event) =>
          requestActionSheet(
            {
              kind: 'link',
              href: url,
              label,
              filename,
              actions: ['download', 'copy-link'],
            },
            event.currentTarget,
          )
        }
      >
        <span className="min-w-0 flex-1">
          <span className="block text-[17px] text-foreground">{label}</span>
          <span className="mt-0.5 block truncate text-xs text-muted-foreground">{sublabel}</span>
        </span>
        <span
          aria-hidden
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary"
        >
          <Download size={16} />
        </span>
      </button>
    </li>
  )
}
