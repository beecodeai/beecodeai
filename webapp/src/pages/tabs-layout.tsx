/**
 * TabsLayout — 大屏三段式 / 手机单栏容器
 *
 * 手机（< lg）：沿用单栏 + 底部 Tab；/home 显示任务/我的列表，子路由整屏。
 * 大屏（>= lg）：左侧导航 + 中列列表 + 右列内容；/home 显示空态。
 */
import { ListTodo, Loader2, Plus, User } from 'lucide-react'
import { Fragment, type ReactNode, useEffect } from 'react'
import { Outlet, useLocation, useNavigate, useSearchParams } from 'react-router'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { AppNav } from '@/components/app-nav'
import { SettingsEmpty, TaskDetailEmpty } from '@/components/detail-empty'
import { CreateTaskDialog } from '@/components/tasks/create-task-dialog'
import { useCreateTaskEntry } from '@/hooks/use-create-task-entry'
import { useIsDesktop } from '@/hooks/use-media-query'
import { cn } from '@/lib/utils'
import { confirmLeaveIfDirty } from '@/navigation/unsaved-guard'
import { useAgentStore } from '@/services/agent-store'
import { useCreateTaskStore } from '@/services/create-task-store'
import { hasLocalRuntime } from '@/services/local-runtime'
import { useProviderStore } from '@/services/provider-store'
import { isTauri } from '@/utils/platform'
import { shouldHideTabBar, shouldShowOnboarding } from './onboarding/first-run'
import { useHostOnboardingRun } from './onboarding/host-onboarding-draft'
import { OnboardingPage } from './onboarding/onboarding-page'
import { Profile, type ProfileKey } from './profile'
import { TaskList } from './tasks/list'

type TabKey = 'tasks' | 'profile'

const tabs: ReadonlyArray<{ key: TabKey; label: string; icon: typeof ListTodo }> = [
  { key: 'tasks', label: '任务', icon: ListTodo },
  { key: 'profile', label: '我的', icon: User },
]

/** 「我的」条目高亮：路径前缀 → ProfileKey。 */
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
  ['admin', '/usage-stats'],
  ['admin', '/audit'],
  ['about', '/about'],
  ['help', '/help'],
  ['help', '/support'],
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
  // 路由推导导航态：/home?tab=profile 或任何非 /home/* 的设置页 = 我的；
  // 公告页按来源保留左栏/底部 tab：from=task → 任务，from=help → 我的。
  const isAnnouncement = location.pathname === '/announcements'
  const announcementFrom = searchParams.get('from')
  const activeTab: TabKey = isAnnouncement
    ? announcementFrom === 'help'
      ? 'profile'
      : 'tasks'
    : searchParams.get('tab') === 'profile' || !isHomePath
      ? 'profile'
      : 'tasks'
  const activeProfileKey = isAnnouncement
    ? announcementFrom === 'help'
      ? 'help'
      : undefined
    : profileKeyFromPath(location.pathname)

  // 首跑：只看助手；数据没加载完时只显示 spinner，不先渲染旧空态。
  const agents = useAgentStore((s) => s.agents)
  const agentsLoaded = useAgentStore((s) => s.loaded)
  const agentsError = useAgentStore((s) => s.error)
  const providers = useProviderStore((s) => s.providers)
  const providersLoaded = useProviderStore((s) => s.loaded)
  const providersError = useProviderStore((s) => s.error)
  const readOnly = useOptionalAppRuntime()?.user?.isReadOnly === true
  // 收尾交接期间：智能体已写进 store，但还没切到对话，首跑页必须继续挂载，不能闪出任务列表。
  const hostRun = useHostOnboardingRun()
  const hostHandoff = hasLocalRuntime() && hostRun.handoff
  const firstRun =
    isHomePage &&
    activeTab === 'tasks' &&
    (hostHandoff ||
      shouldShowOnboarding({
        agentsLoaded,
        agentsError,
        providersLoaded,
        providersError,
        readOnly,
        agentCount: agents.length,
        providerCount: providers.length,
      }))
  const onboardingPending =
    isHomePage &&
    activeTab === 'tasks' &&
    (!agentsLoaded || !providersLoaded) &&
    agentsError === null &&
    providersError === null &&
    !readOnly
  const hostFirstRun = shouldHideTabBar({
    host: hasLocalRuntime(),
    isHomePage,
    activeTab,
    firstRun,
    onboardingPending,
  })

  // C 键唤起创建任务层：焦点在输入区、输入法组合、有修饰键、已有浮层时不触发。
  // 只在真正的桌面宽度（≥1024）或桌面壳里接管：768—1023 的窄窗口留给浏览器自己的快捷键。
  const isDesktop = useIsDesktop()
  const createOpen = useCreateTaskStore((state) => state.open)
  // 入口位置与可用性只在这一处判：Tab 栏渲染时段用 Tab 中间 +，桌面壳 / 大屏用标题栏 +。
  const { canCreate: canCreateTask, tabBarEntry } = useCreateTaskEntry()
  const openCreateTask = useCreateTaskStore((state) => state.openCreateTask)
  useEffect(() => {
    if (!isDesktop) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (window.innerWidth < 1024 && !isTauri()) return
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (event.key.toLowerCase() !== 'c') return
      if (event.isComposing) return
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return
      if (createOpen) return
      if (document.querySelector('[role="dialog"][data-state="open"]')) return
      event.preventDefault()
      openCreateTask()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isDesktop, createOpen, openCreateTask])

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
          firstRun || onboardingPending ? 'flex flex-1' : 'lg:w-[360px] lg:flex-none',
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
          {onboardingPending ? (
            <div
              className="flex flex-1 items-center justify-center"
              data-testid="onboarding-pending"
            >
              <Loader2 className="size-5 animate-spin text-muted-foreground" />
            </div>
          ) : firstRun ? (
            <OnboardingPage />
          ) : (
            <TaskList />
          )}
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
        {!isTauri() && isHomePage && !hostFirstRun && (
          <nav
            data-testid="mobile-tab-bar"
            className="flex shrink-0 border-t border-border bg-background lg:hidden"
            style={{ paddingBottom: 'var(--safe-area-bottom)' }}
          >
            {tabs.map((tab, index) => {
              const active = activeTab === tab.key
              const Icon = tab.icon
              return (
                <Fragment key={tab.key}>
                  {/* 创建任务：动作，不是第三个 Tab —— 无标签、无选中态；与标题栏 + 互斥。 */}
                  {index === 1 && canCreateTask && tabBarEntry && (
                    <button
                      type="button"
                      aria-label="新建任务"
                      data-testid="mobile-tab-create"
                      onClick={openCreateTask}
                      className="flex w-16 shrink-0 flex-col items-center justify-center py-1.5"
                    >
                      <span className="flex size-12 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-sm transition-transform active:scale-95">
                        <Plus size={26} />
                      </span>
                    </button>
                  )}
                  <button
                    type="button"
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
                </Fragment>
              )
            })}
          </nav>
        )}
      </div>

      {/* 右列：手机子路由整屏；大屏始终显示，/home 时空态 */}
      <div
        className={cn(
          'min-h-0 min-w-0 flex-col',
          firstRun || onboardingPending
            ? 'hidden'
            : isHomePage
              ? 'hidden lg:flex lg:flex-1'
              : 'flex flex-1',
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
      <CreateTaskDialog />
    </div>
  )
}
