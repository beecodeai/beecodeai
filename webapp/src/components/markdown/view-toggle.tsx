import { cn } from '@/lib/utils'

/**
 * 块头里的一组互斥视图切换（阅读 / 原文、渲染 / 原文）。
 *
 * 两个按钮贴在一起，只留一圈 1px 外框；外框用覆盖层绘制，不占盒子尺寸，
 * 选中态靠浅主色填充表达，不再给选中的那个单独描边。
 *
 * 某个选项不可用时传 disabled：按钮置灰、不可点，但仍留在组里 ——
 * 用于 diff 解析失败时固定显示「原文」，让用户知道这是被锁定的原文模式。
 */
export function ViewToggle<T extends string>({
  options,
  value,
  onChange,
}: {
  options: readonly { value: T; label: string; disabled?: boolean }[]
  value: T
  onChange: (value: T) => void
}) {
  return (
    <div className="relative flex h-6 shrink-0 overflow-hidden rounded-md print:hidden">
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 rounded-md border border-border"
      />
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={value === option.value}
          disabled={option.disabled}
          onClick={() => onChange(option.value)}
          className={cn(
            'h-full min-w-14 px-1 text-center text-[11.5px] leading-6 transition-colors',
            value === option.value
              ? 'bg-[#ebf4ff] font-semibold text-[#1565c0]'
              : 'bg-background text-[#57606a] hover:text-foreground',
            option.disabled &&
              'cursor-not-allowed bg-background text-[#9ca3af] hover:text-[#9ca3af]',
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}
