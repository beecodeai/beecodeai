/**
 * TabsLayout — 大屏三段式 / 手机单栏容器
 *
 * 手机（< lg）：沿用单栏 + 底部 Tab；/home 显示任务/我的列表，子路由整屏。
 * 大屏（>= lg）：左侧导航 + 中列列表 + 右列内容；/home 显示空态。
 */
import { ListTodo, User } from 'lucide-react'
import { type ReactNode, useEffect } from 'react'
import { Outlet, useLocation, useNavigate, useSearchParams } from 'react-router'
import { AppNav } from '@/components/app-nav'
import { SettingsEmpty, TaskDetailEmpty } from '@/components/detail-empty'
import { cn } from '@/lib/utils'
import { confirmLeaveIfDirty } from '@/navigation/unsaved-guard'
import { useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useRepoStore } from '@/services/repo-store'
import { closedScopeTeamId, useTaskStore } from '@/services/task-store'
import { useTeamStore } from '@/services/team-store'
import { isTauri } from '@/utils/platform'
import { shouldShowOnboarding } from './onboarding/first-run'
import { OnboardingPage } from './onboarding/onboarding-page'
import { Profile, type ProfileKey } from './profile'
import { TaskList } from './tasks/list'

type TabKey = 'tasks' | 'profile'

const tabs: ReadonlyArray<{ key: TabKey; label: string; icon: typeof ListTodo }> = [
  { key: 'tasks', label: '任务', icon: ListTodo },
  { key: 'profile', label: '我的', icon: User },
]

/** 「我的」条目高亮：路径前缀 → ProfileKey。关于（/about）全屏打开，不在此列。 */
const PROFILE_PREFIXES: ReadonlyArray<readonly [ProfileKey, string]> = [
  ['local', '/local'],
  ['settings', '/settings'],
  ['agents', '/agents'],
  ['computers', '/computers'],
  ['computers', '/resources'],
  ['models', '/models'],
  ['repos', '/repos'],
  ['credentials', '/credentials'],
  ['memory', '/users'],
  ['memory', '/memories'],
  ['teams', '/teams'],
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

  // 首跑：没有任何任务、也没有任何智能体（且数据都加载完成）时，整块业务区换成 onboarding。
  const agents = useAgentStore((s) => s.agents)
  const agentsLoaded = useAgentStore((s) => s.loaded)
  const reposLoaded = useRepoStore((s) => s.loaded)
  const computersLoaded = useComputerStore((s) => s.loaded)
  const tasksLoading = useTaskStore((s) => s.loading)
  const openTaskCount = useTaskStore((s) => s.openTaskIds.length)
  const closedTaskCount = useTaskStore((s) => s.closedTotal)
  const closedQueryTeamId = useTaskStore((s) => s.closedQueryTeamId)
  const closedLoaded = useTaskStore((s) => s.closedLoaded)
  const loadClosedTasks = useTaskStore((s) => s.loadClosedTasks)
  const activeTeamId = useTeamStore((s) => s.activeTeamId)
  // 「全部任务」(-1) 与「我的」(-2) 的 closed 范围都是 null，不能拿 teamId 直接比
  const closedScope = closedScopeTeamId(activeTeamId)

  // 已关闭任务默认不加载；首跑判定前先取一次摘要，否则「只有已关闭任务」的用户会被误判成新人。
  useEffect(() => {
    if (!agentsLoaded || agents.length > 0) return
    // 只认当前团队加载过的摘要；切团队后要重新拉，不能用上一个团队的结论
    if (openTaskCount > 0 || (closedLoaded && closedQueryTeamId === closedScope)) return
    void loadClosedTasks({ teamId: activeTeamId })
  }, [
    activeTeamId,
    agents.length,
    agentsLoaded,
    closedLoaded,
    closedQueryTeamId,
    closedScope,
    loadClosedTasks,
    openTaskCount,
  ])
  const firstRun =
    isHomePage &&
    activeTab === 'tasks' &&
    shouldShowOnboarding({
      agentsLoaded,
      reposLoaded,
      computersLoaded,
      tasksLoading,
      agentCount: agents.length,
      openTaskCount,
      closedTaskCount,
      closedLoaded: closedLoaded && closedQueryTeamId === closedScope,
    })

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
      {/* 大屏左侧导航；桌面（Tauri）由 DesktopShell 渲染唯一 AppNav，这里不渲染 */}
      {!isTauri() && (
        <AppNav
          active={activeTab}
          onSelect={(key) => {
            if (key === 'tasks' || key === 'profile') void setActiveTab(key)
          }}
          className="hidden lg:flex"
        />
      )}

      {/* 中列：手机整栏 / 大屏固定 360；手机子路由下整体隐藏，避免与右列分高 */}
      <div
        data-testid="list-column"
        className={cn(
          'min-h-0 min-w-0 flex-col overflow-hidden lg:border-r lg:border-border',
          firstRun ? 'flex flex-1' : 'lg:w-[360px] lg:flex-none',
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
          {firstRun ? <OnboardingPage /> : <TaskList />}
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

        {/* 手机底部 Tab — 仅首页显示；桌面由壳层 AppNav 承担，不渲染 */}
        {!isTauri() && isHomePage && (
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
                    'min-h-[var(--touch-target-min)]',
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
          firstRun ? 'hidden' : isHomePage ? 'hidden lg:flex lg:flex-1' : 'flex flex-1',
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
