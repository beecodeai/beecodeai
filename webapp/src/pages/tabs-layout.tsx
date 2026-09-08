/**
 * TabsLayout — 底部 Tab 容器
 *
 * 单条 /home 路由，内部用 state 切换"任务" / "我的"。
 * 两个子组件同时挂载、用 hidden 类切显隐 → 切 tab 保留 state 与滚动位置。
 *
 * 注意：SDK client 和数据初始化已由 App.tsx 统一处理，
 * 此组件只负责 UI 展示，不需要初始化逻辑。
 */

import { ListTodo, User } from 'lucide-react'
import { Outlet, useLocation, useSearchParams } from 'react-router'
import { cn } from '@/lib/utils'
import { Profile } from './profile'
import { TaskList } from './tasks/list'

type TabKey = 'tasks' | 'profile'

const tabs: ReadonlyArray<{ key: TabKey; label: string; icon: typeof ListTodo }> = [
  { key: 'tasks', label: '任务', icon: ListTodo },
  { key: 'profile', label: '我的', icon: User },
]

export function TabsLayout() {
  const [searchParams, setSearchParams] = useSearchParams()
  const location = useLocation()
  const activeTab: TabKey = searchParams.get('tab') === 'profile' ? 'profile' : 'tasks'

  const setActiveTab = (tab: TabKey) => {
    setSearchParams(tab === 'tasks' ? {} : { tab }, { replace: true })
  }

  // 精确匹配 /home 时显示 Tab 内容，子路由时显示 Outlet
  const isHomePage = location.pathname === '/home'

  return (
    <div className="flex h-full flex-col">
      {/* Content area — 所有面板同时挂载，用 hidden 切显隐以保留状态/滚动 */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        <div
          className={cn(
            isHomePage && activeTab === 'tasks'
              ? 'flex flex-col flex-1 min-w-0 overflow-hidden'
              : 'hidden',
          )}
        >
          <TaskList />
        </div>
        <div
          className={cn(
            isHomePage && activeTab === 'profile'
              ? 'flex flex-col flex-1 min-w-0 overflow-hidden'
              : 'hidden',
          )}
        >
          <Profile active={isHomePage && activeTab === 'profile'} />
        </div>
        <div className={cn(isHomePage ? 'hidden' : 'flex flex-col flex-1 min-w-0 overflow-hidden')}>
          <Outlet />
        </div>
      </div>

      {/* Bottom tab bar — 仅首页显示 */}
      {isHomePage && (
        <nav
          className="flex border-t border-border bg-background shrink-0"
          style={{ paddingBottom: 'var(--safe-area-bottom)' }}
        >
          {tabs.map((tab) => {
            const active = activeTab === tab.key
            const Icon = tab.icon
            return (
              <button
                type="button"
                key={tab.key}
                onClick={() => setActiveTab(tab.key)}
                className={cn(
                  'flex-1 flex flex-col items-center justify-center py-3 gap-1 text-xs font-medium transition-colors',
                  'min-h-[--touch-target-min]',
                  active ? 'text-primary' : 'text-muted-foreground',
                )}
              >
                <Icon size={24} />
                <span>{tab.label}</span>
              </button>
            )
          })}
        </nav>
      )}
    </div>
  )
}
