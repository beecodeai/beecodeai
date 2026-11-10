import { cn } from '@/lib/utils'

/**
 * 代码 / diff 块头的自动换行开关。
 *
 * 文案固定「自动换行」：白底 = 不换行（默认），浅蓝底 + 蓝字 = 自动换行。
 * 开启态和「阅读 / 原文」「关注 / 已关注」的选中态一致：只靠浅色底 + 主色文字，
 * 不叠加彩色边框（两层强调会显得重）。
 *
 * 与 CopyButton 同尺寸（h-6 / min-w-14），两个按钮并排时宽度稳定、不跳动。
 */
export function WrapToggle({ wrap, onToggle }: { wrap: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={wrap}
      onClick={onToggle}
      className={cn(
        'inline-flex h-6 min-w-14 shrink-0 items-center justify-center rounded-md border border-border px-1 text-[11.5px] leading-6 transition-colors print:hidden',
        wrap
          ? 'bg-[#ebf4ff] font-semibold text-[#1565c0]'
          : 'bg-background text-[#57606a] hover:text-foreground',
      )}
    >
      自动换行
    </button>
  )
}
