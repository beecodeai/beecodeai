import { useClipboard } from '@/hooks/use-clipboard'
import { cn } from '@/lib/utils'

/**
 * Markdown 块头的统一复制按钮：代码块 / diff / mermaid / svg 共用。
 *
 * 纯文字、最小宽度 56px —— 从「复制」变成「已复制」时宽度不变，旁边控件不会被挤动。
 */
export function CopyButton({ text, className }: { text: string; className?: string }) {
  const { copy, copied } = useClipboard()
  return (
    <button
      type="button"
      onClick={() => void copy(text)}
      className={cn(
        'inline-flex h-6 min-w-14 shrink-0 items-center justify-center rounded-md border border-border bg-background px-1 text-[11.5px] leading-6 text-[#57606a] transition-colors hover:text-foreground active:bg-muted print:hidden',
        className,
      )}
    >
      {copied ? '已复制' : '复制'}
    </button>
  )
}
