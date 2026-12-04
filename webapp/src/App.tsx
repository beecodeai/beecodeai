import { BrowserRouter, MemoryRouter, Navigate, Route, Routes, useNavigate } from 'react-router'
import { AppController, useAppRuntime } from './app/app-controller'
import { BootstrapGate } from './app/bootstrap-gate'
import { DesktopShell, readDesktopInitialRoute } from './app/desktop-shell'
import { PlatformShell } from './app/platform-shell'
import { ErrorBoundary } from './components/error-boundary'
import { AboutPage } from './pages/about'
import { AccountDetail } from './pages/account-detail'
import { AccountManagement } from './pages/account-management'
import { AdminPage } from './pages/admin'
import { AgentCreate } from './pages/agents/create'
import { AgentDetail } from './pages/agents/detail'
import { AgentsList } from './pages/agents/list'
import { AnnouncementsPage } from './pages/announcements'
import { AuditLogPage } from './pages/audit-log'
import { ChangePassword } from './pages/change-password'
import { ComputerCreate } from './pages/computers/create'
import { ComputerDetail } from './pages/computers/detail'
import { ComputersList } from './pages/computers/list'
import { ComputerResourcesPage } from './pages/computers/resources'
import { ComputerSkillDetailPage, ComputerSkillsPage } from './pages/computers/skills'
import { CredentialForm } from './pages/credentials/create'
import { CredentialsList } from './pages/credentials/list'
import { ControlPanel } from './pages/desktop/control-panel'
import { DiagnosticLogPage } from './pages/diagnostic-log'
import { GitConfigPage } from './pages/git-config'
import { HelpCenterPage } from './pages/help-center'
import { LocalConnectPage } from './pages/local/connect'
import { LocalPage } from './pages/local/page'
import { MemoryDetailPage } from './pages/memories/detail'
import { TeamMemories, UserMemories } from './pages/memories/list'
import { Models } from './pages/models'
import { PerformancePage } from './pages/performance'
import { PerformanceModelDetail } from './pages/performance/model-detail'
import { PersonalSettings } from './pages/personal-settings'
import { ProgramTokenDetail } from './pages/program-tokens/detail'
import { ProgramTokensList } from './pages/program-tokens/list'
import { ProviderCreate } from './pages/providers/create'
import { ProviderEdit } from './pages/providers/edit'
import { RepoCreate } from './pages/repos/create'
import { RepoDetail } from './pages/repos/detail'
import { ReposList } from './pages/repos/list'
import { SearchManagementPage } from './pages/search-management'
import { SetupScreen } from './pages/setup'
import { SupportPage } from './pages/support'
import { TabsLayout } from './pages/tabs-layout'
import { TaskDetail } from './pages/tasks/detail'
import { TaskEdit } from './pages/tasks/edit'
import { TaskSearch } from './pages/tasks/search'
import { SessionDetail } from './pages/tasks/session-detail'
import { TeamDetail } from './pages/teams/detail'
import { TeamForm } from './pages/teams/form'
import { TeamsList } from './pages/teams/list'
import { TeamMembers } from './pages/teams/members'
import { UsageStatsPage } from './pages/usage-stats'
import { isTauri } from './utils/platform'

export function ProductRoutes() {
  return (
    <Routes>
      <Route path="/" element={<Navigate to="/home" replace />} />
      {/*
        无路径布局：本身不占 URL 段，所有产品页共用同一容器。
        注意：不要再放 index 子路由——无路径布局的 index 会命中 "/"，
        排名高于上面的 "/" 重定向，导致首页白屏。
      */}
      <Route element={<TabsLayout />}>
        <Route path="/home" element={null} />
        <Route path="/home/search" element={<TaskSearch />} />
        {/* 旧创建页已下线：深链回到列表，由列表上的「+」进入创建层。 */}
        <Route path="/home/tasks/create" element={<Navigate to="/home" replace />} />
        <Route path="/home/tasks/:id" element={<TaskDetail />} />
        <Route path="/home/tasks/:id/edit" element={<TaskEdit />} />
        <Route path="/home/tasks/:id/sessions/:sessionId" element={<SessionDetail />} />

        {/* 设置页：URL 不变，仅渲染位置改为容器右栏 */}
        <Route path="/agents" element={<AgentsList />} />
        <Route path="/agents/create" element={<AgentCreate />} />
        <Route path="/agents/:id" element={<AgentDetail />} />
        <Route path="/users/:userId/memories" element={<UserMemories />} />
        <Route path="/memories/:id" element={<MemoryDetailPage />} />
        <Route path="/repos" element={<ReposList />} />
        <Route path="/repos/create" element={<RepoCreate />} />
        <Route path="/repos/:id" element={<RepoDetail />} />
        <Route path="/models" element={<Models />} />
        <Route path="/models/create" element={<ProviderCreate />} />
        <Route path="/models/:id/edit" element={<ProviderEdit />} />
        <Route path="/credentials" element={<CredentialsList />} />
        <Route path="/credentials/create" element={<CredentialForm />} />
        <Route path="/credentials/:id/detail" element={<CredentialForm />} />
        <Route path="/teams" element={<TeamsList />} />
        <Route path="/teams/create" element={<TeamForm />} />
        <Route path="/teams/:id" element={<TeamDetail />} />
        <Route path="/teams/:id/members" element={<TeamMembers />} />
        <Route path="/teams/:teamId/memories" element={<TeamMemories />} />
        <Route path="/usage" element={<Navigate to="/performance" replace />} />
        <Route path="/performance" element={<PerformancePage />} />
        <Route path="/performance/models/:modelKey" element={<PerformanceModelDetail />} />
        <Route path="/computers" element={<ComputersList />} />
        <Route path="/computers/create" element={<ComputerCreate />} />
        <Route path="/computers/:computerId" element={<ComputerDetail />} />
        <Route path="/computers/:computerId/skills" element={<ComputerSkillsPage />} />
        <Route
          path="/computers/:computerId/skills/:skillName"
          element={<ComputerSkillDetailPage />}
        />
        <Route path="/resources" element={<Navigate to="/computers" replace />} />
        <Route path="/resources/:computerId" element={<ComputerResourcesPage />} />
        <Route path="/admin" element={<AdminPage />} />
        <Route path="/git-config" element={<GitConfigPage />} />
        <Route path="/search-service" element={<SearchManagementPage />} />
        <Route path="/usage-stats" element={<UsageStatsPage />} />
        <Route path="/audit" element={<AuditLogPage />} />
        <Route path="/account" element={<AccountManagement />} />
        <Route path="/account/:userId" element={<AccountDetail />} />
        <Route path="/account/change-password" element={<ChangePassword />} />
        <Route path="/settings" element={<PersonalSettings />} />
        <Route path="/program-tokens" element={<ProgramTokensList />} />
        <Route path="/program-tokens/:id" element={<ProgramTokenDetail />} />
      </Route>
      <Route path="*" element={<Navigate to="/home" replace />} />
    </Routes>
  )
}

/**
 * 本机控制面：登录前后都要能进，所以和 /about 一样放在 BootstrapGate 之外；
 * 已进入业务（ready）时套 TabsLayout，从「我的 → 本机」进来就是右栏。
 */
function LocalRoute() {
  const { status } = useAppRuntime()
  const page = <LocalPage />
  if (status !== 'ready') return page
  return <TabsLayout>{page}</TabsLayout>
}

/**
 * /about 必须在 BootstrapGate 之外（未初始化时也能看版本）；
 * 已初始化（ready）时套 TabsLayout，与其它设置页一样进入右栏。
 */
function AboutRoute() {
  const { status } = useAppRuntime()
  if (status !== 'ready') return <AboutPage />
  return (
    <TabsLayout>
      <AboutPage />
    </TabsLayout>
  )
}

/**
 * /diagnostics 和 /about 一样放在 BootstrapGate 之外：诊断日志只读本机日志，
 * 未登录也要能看；已初始化（ready）时套 TabsLayout，与其它设置页一样进入右栏。
 */
function DiagnosticRoute() {
  const { status } = useAppRuntime()
  if (status !== 'ready') return <DiagnosticLogPage />
  return (
    <TabsLayout>
      <DiagnosticLogPage />
    </TabsLayout>
  )
}

function HelpRoute() {
  const { status } = useAppRuntime()
  const page = <HelpCenterPage />
  if (status !== 'ready') return page
  return <TabsLayout>{page}</TabsLayout>
}

function SupportRoute() {
  const { status } = useAppRuntime()
  const page = <SupportPage />
  if (status !== 'ready') return page
  return <TabsLayout>{page}</TabsLayout>
}

function AnnouncementRoute() {
  const { status } = useAppRuntime()
  const page = <AnnouncementsPage />
  if (status !== 'ready') return page
  return <TabsLayout>{page}</TabsLayout>
}

function DesktopConnectRoute() {
  const runtime = useAppRuntime()
  const navigate = useNavigate()
  return (
    <SetupScreen
      initialMode="connect"
      initialConnectTab="daemon"
      daemonOnly={runtime.status === 'ready'}
      readOnly={runtime.user?.isReadOnly === true}
      onConnect={runtime.connectServer}
      onBack={() => navigate('/desktop')}
    />
  )
}

export function AppRoutes() {
  if (isTauri()) {
    return (
      <Routes>
        <Route element={<DesktopShell />}>
          <Route path="/desktop" element={<ControlPanel />} />
          <Route path="/desktop/connect" element={<DesktopConnectRoute />} />
          <Route path="/about" element={<AboutRoute />} />
          <Route path="/help" element={<HelpRoute />} />
          <Route path="/support" element={<SupportRoute />} />
          <Route path="/announcements" element={<AnnouncementRoute />} />
          <Route path="/diagnostics" element={<DiagnosticRoute />} />
          <Route path="/version" element={<Navigate to="/about" replace />} />
          <Route
            path="*"
            element={
              <BootstrapGate>
                <ProductRoutes />
              </BootstrapGate>
            }
          />
        </Route>
      </Routes>
    )
  }
  return (
    <Routes>
      <Route path="/about" element={<AboutRoute />} />
      <Route path="/help" element={<HelpRoute />} />
      <Route path="/support" element={<SupportRoute />} />
      <Route path="/announcements" element={<AnnouncementRoute />} />
      <Route path="/diagnostics" element={<DiagnosticRoute />} />
      <Route path="/local" element={<LocalRoute />} />
      <Route path="/local/connect" element={<LocalConnectPage />} />
      <Route path="/version" element={<Navigate to="/about" replace />} />
      <Route
        path="*"
        element={
          <BootstrapGate>
            <ProductRoutes />
          </BootstrapGate>
        }
      />
    </Routes>
  )
}

export default function App() {
  // 边界放在最外层：AppController / PlatformShell 自身和全局弹层都在它里面。
  // 之前只包路由 children，边界外一抛错就是 uncaught，React 19 会卸载整棵树 → 白屏。
  if (!isTauri()) {
    return (
      <BrowserRouter>
        <ErrorBoundary>
          <AppController>
            <PlatformShell>
              <AppRoutes />
            </PlatformShell>
          </AppController>
        </ErrorBoundary>
      </BrowserRouter>
    )
  }
  return (
    <MemoryRouter initialEntries={[readDesktopInitialRoute()]}>
      <ErrorBoundary>
        <AppController>
          <PlatformShell>
            <AppRoutes />
          </PlatformShell>
        </AppController>
      </ErrorBoundary>
    </MemoryRouter>
  )
}
