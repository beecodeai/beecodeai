/**
 * TabsLayout — 大屏三段式 / 手机单栏容器
 *
 * 手机（< lg）：沿用单栏 + 底部 Tab；/home 显示任务/我的列表，子路由整屏。
 * 大屏（>= lg）：左侧导航 + 中列列表 + 右列内容；/home 显示空态。
 */
import { ListTodo, User } from 'lucide-react'
import type { ReactNode } from 'react'
import { Outlet, useLocation, useNavigate, useSearchParams } from 'react-router'
import { SettingsEmpty, TaskDetailEmpty } from '@/components/detail-empty'
import { cn } from '@/lib/utils'
import { confirmLeaveIfDirty } from '@/navigation/unsaved-guard'
import { Profile, type ProfileKey } from './profile'
import { TaskList } from './tasks/list'

type TabKey = 'tasks' | 'profile'

const tabs: ReadonlyArray<{ key: TabKey; label: string; icon: typeof ListTodo }> = [
  { key: 'tasks', label: '任务', icon: ListTodo },
  { key: 'profile', label: '我的', icon: User },
]

/** 「我的」条目高亮：路径前缀 → ProfileKey。关于（/about）全屏打开，不在此列。 */
const PROFILE_PREFIXES: ReadonlyArray<readonly [ProfileKey, string]> = [
  ['settings', '/settings'],
  ['agents', '/agents'],
  ['computers', '/computers'],
  ['computers', '/resources'],
  ['models', '/models'],
  ['repos', '/repos'],
  ['credentials', '/credentials'],
  ['memory', '/users'],
  ['memory', '/memories'],
  ['collections', '/collections'],
  ['account', '/account'],
  ['performance', '/performance'],
  ['admin', '/admin'],
  ['admin', '/search-service'],
  ['admin', '/git-config'],
  ['admin', '/backup-status'],
  ['admin', '/audit'],
  ['about', '/about'],
]

function profileKeyFromPath(pathname: string): ProfileKey | undefined {
  return PROFILE_PREFIXES.find(
    ([, prefix]) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  )?.[0]
}

export function TabsLayout({ children }: { children?: ReactNode }) {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const location = useLocation()
  const isHomePage = location.pathname === '/home'
  const isHomePath = isHomePage || location.pathname.startsWith('/home/')
  // 路由推导导航态：/home?tab=profile 或任何非 /home/* 的设置页 = 我的
  const activeTab: TabKey =
    searchParams.get('tab') === 'profile' || !isHomePath ? 'profile' : 'tasks'
  const activeProfileKey = profileKeyFromPath(location.pathname)

  const setActiveTab = async (tab: TabKey) => {
    if (!(await confirmLeaveIfDirty())) return
    if (!isHomePage) {
      navigate(tab === 'tasks' ? '/home' : '/home?tab=profile')
      return
    }
    setSearchParams(tab === 'tasks' ? {} : { tab }, { replace: true })
  }

  return (
    <div className="flex h-full min-h-0 flex-col lg:flex-row">
      {/* 大屏左侧导航；手机端仍用底部 Tab */}
      <nav
        data-testid="desktop-nav"
        className="hidden shrink-0 flex-col gap-1 border-r border-border bg-muted/30 pt-2 lg:flex lg:w-16"
      >
        {tabs.map((tab) => {
          const active = activeTab === tab.key
          const Icon = tab.icon
          return (
            <button
              type="button"
              key={tab.key}
              onClick={() => void setActiveTab(tab.key)}
              className={cn(
                'flex flex-col items-center justify-center gap-1 py-2.5 text-xs font-medium transition-colors',
                active ? 'text-primary' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <Icon size={22} />
              <span>{tab.label}</span>
            </button>
          )
        })}
      </nav>

      {/* 中列：手机整栏 / 大屏固定 360；手机子路由下整体隐藏，避免与右列分高 */}
      <div
        data-testid="list-column"
        className={cn(
          'min-h-0 min-w-0 flex-col overflow-hidden lg:w-[360px] lg:flex-none lg:border-r lg:border-border',
          isHomePage ? 'flex flex-1' : 'hidden lg:flex',
        )}
      >
        <div
          className={cn(
            'min-h-0 min-w-0 flex-col overflow-hidden',
            activeTab === 'tasks'
              ? isHomePage
                ? 'flex flex-1'
                : 'hidden lg:flex lg:flex-1'
              : 'hidden',
          )}
        >
          <TaskList />
        </div>
        <div
          className={cn(
            'min-h-0 min-w-0 flex-col overflow-hidden',
            activeTab === 'profile'
              ? isHomePage
                ? 'flex flex-1'
                : 'hidden lg:flex lg:flex-1'
              : 'hidden',
          )}
        >
          <Profile active={activeTab === 'profile'} activeKey={activeProfileKey} />
        </div>

        {/* 手机底部 Tab — 仅首页显示 */}
        {isHomePage && (
          <nav
            data-testid="mobile-tab-bar"
            className="flex shrink-0 border-t border-border bg-background lg:hidden"
            style={{ paddingBottom: 'var(--safe-area-bottom)' }}
          >
            {tabs.map((tab) => {
              const active = activeTab === tab.key
              const Icon = tab.icon
              return (
                <button
                  type="button"
                  key={tab.key}
                  onClick={() => void setActiveTab(tab.key)}
                  className={cn(
                    'flex flex-1 flex-col items-center justify-center gap-1 py-3 text-xs font-medium transition-colors',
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

      {/* 右列：手机子路由整屏；大屏始终显示，/home 时空态 */}
      <div
        className={cn(
          'min-h-0 min-w-0 flex-col',
          isHomePage ? 'hidden lg:flex lg:flex-1' : 'flex flex-1',
        )}
      >
        <div className="flex h-full min-h-0 w-full flex-col">
          {isHomePage ? (
            activeTab === 'tasks' ? (
              <TaskDetailEmpty />
            ) : (
              <SettingsEmpty />
            )
          ) : (
            (children ?? <Outlet />)
          )}
        </div>
      </div>
    </div>
  )
}
