import { ListTodo, Monitor, User } from 'lucide-react'
import { cn } from '@/lib/utils'
import { isTauri } from '@/utils/platform'

export type AppNavKey = 'tasks' | 'profile' | 'desktop'

const TOP_ITEMS: ReadonlyArray<{
  key: 'tasks' | 'profile'
  label: string
  icon: typeof ListTodo
}> = [
  { key: 'tasks', label: '任务', icon: ListTodo },
  { key: 'profile', label: '我的', icon: User },
]

interface AppNavProps {
  active: AppNavKey
  onSelect: (key: AppNavKey) => void
  className?: string
  /** Setup/登录态：任务/我的置灰不可点；本机保持可点。 */
  disabled?: boolean
}

/**
 * 唯一左侧导航（任务 / 我的 / 本机）。
 *
 * 桌面由 DesktopShell 渲染（含「本机」）；非桌面由 TabsLayout 渲染（无「本机」）。
 * 只做展示与回调，路由与未保存守卫由调用方决定。
 */
export function AppNav({ active, onSelect, className, disabled = false }: AppNavProps) {
  const item = (key: AppNavKey, label: string, Icon: typeof ListTodo, itemDisabled: boolean) => {
    const selected = active === key
    return (
      <button
        type="button"
        key={key}
        aria-label={label}
        aria-current={selected ? 'page' : undefined}
        disabled={itemDisabled}
        onClick={() => {
          if (!itemDisabled) onSelect(key)
        }}
        className={cn(
          'flex flex-col items-center justify-center gap-1 py-2.5 text-xs font-medium transition-colors',
          selected ? 'text-primary' : 'text-muted-foreground hover:text-foreground',
          itemDisabled && 'cursor-not-allowed opacity-40 hover:text-muted-foreground',
        )}
      >
        <Icon size={22} />
        <span>{label}</span>
      </button>
    )
  }

  return (
    <nav
      data-testid="desktop-nav"
      className={cn(
        'w-16 shrink-0 flex-col gap-1 border-r border-border bg-muted/30 pt-2',
        className,
      )}
    >
      {TOP_ITEMS.map((entry) => item(entry.key, entry.label, entry.icon, disabled))}
      {isTauri() ? (
        <div className="mt-auto flex flex-col pb-2">{item('desktop', '本机', Monitor, false)}</div>
      ) : null}
    </nav>
  )
}
