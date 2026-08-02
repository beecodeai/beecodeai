import { useMemo } from 'react'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router'
import { ErrorScreen } from '@/components/error-screen.js'
import { LoadingScreen } from '@/components/loading-screen.js'
import { STORAGE_KEYS } from '@/constants/config.js'
import { APP_ENV } from '@/constants/env'
import { useAppState } from '@/hooks/use-app-state.js'
import { CapacitorBleTransport } from './features/provisioning/ble/capacitor-transport'
import { useProvisioningLifecycle } from './features/provisioning/lifecycle'
import { AgentCreate } from './pages/agents/create'
import { AgentDetail } from './pages/agents/detail'
import { AgentsList } from './pages/agents/list'
import { CollectionCreate } from './pages/collections/create'
import { CollectionDetail } from './pages/collections/detail'
import { CollectionsList } from './pages/collections/list'
import { CredentialCreate } from './pages/credentials/create'
import { CredentialList } from './pages/credentials/list'
import { DaemonPage } from './pages/daemon'
import { DebugTailwind } from './pages/debug-tailwind'
import { DeviceConnect } from './pages/devices/connect'
import { DeviceDiscover } from './pages/devices/discover'
import { DeviceNetwork } from './pages/devices/network'
import { DeviceSecurity, DeviceStatus, DeviceSystemInfo } from './pages/devices/status'
import { Layout } from './pages/layout'
import { Models } from './pages/models'
import { ProviderCreate } from './pages/providers/create'
import { ProviderEdit } from './pages/providers/edit'
import { RepoCreate } from './pages/repos/create'
import { RepoDetail } from './pages/repos/detail'
import { ReposList } from './pages/repos/list'
import { SetupScreen } from './pages/setup'
import { StageCreate } from './pages/stages/create'
import { StageEdit } from './pages/stages/edit'
import { StageList } from './pages/stages/list'
import { TabsLayout } from './pages/tabs-layout'
import { TaskCreate } from './pages/tasks/create'
import { TaskDetail } from './pages/tasks/detail'
import { TaskEdit } from './pages/tasks/edit'
import { SessionDetail } from './pages/tasks/session-detail'
import { UsagePage } from './pages/usage'

export default function App() {
  const { status, error, retry, handleSetupComplete } = useAppState()
  useProvisioningLifecycle()

  // 未配置 → 显示 Setup 界面
  if (status === 'setup') {
    return <SetupScreen onComplete={handleSetupComplete} />
  }

  // 加载中 → 显示 Loading
  if (status === 'loading' || status === 'init') {
    return <LoadingScreen />
  }

  // 加载失败 → 显示错误
  if (status === 'error') {
    return (
      <ErrorScreen
        error={error || '未知错误'}
        onRetry={retry}
        onReconfigure={() => {
          // 清除配置，重新进入 setup 状态
          localStorage.removeItem(STORAGE_KEYS.DAEMON_URL)
          window.location.reload()
        }}
      />
    )
  }

  // 就绪 → 显示正常路由
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<Navigate to="/home" replace />} />
        <Route element={<Layout />}>
          <Route path="/home" element={<TabsLayout />}>
            <Route index element={null} />
            <Route path="tasks/create" element={<TaskCreate />} />
            <Route path="tasks/:id" element={<TaskDetail />} />
            <Route path="tasks/:id/edit" element={<TaskEdit />} />
            <Route path="tasks/:id/sessions/:sessionId" element={<SessionDetail />} />
          </Route>
          <Route path="/agents" element={<AgentsList />} />
          <Route path="/agents/create" element={<AgentCreate />} />
          <Route path="/agents/:id" element={<AgentDetail />} />
          <Route path="/repos" element={<ReposList />} />
          <Route path="/repos/create" element={<RepoCreate />} />
          <Route path="/repos/:id" element={<RepoDetail />} />
          <Route path="/collections" element={<CollectionsList />} />
          <Route path="/collections/create" element={<CollectionCreate />} />
          <Route path="/collections/:id" element={<CollectionDetail />} />
          <Route path="/stages" element={<StageList />} />
          <Route path="/stages/create" element={<StageCreate />} />
          <Route path="/stages/:id/edit" element={<StageEdit />} />
          <Route path="/models" element={<Models />} />
          <Route path="/models/create" element={<ProviderCreate />} />
          <Route path="/models/:id/edit" element={<ProviderEdit />} />
          <Route path="/daemon" element={<DaemonPage />} />
          <Route path="/usage" element={<UsagePage />} />
          <Route path="/credentials" element={<CredentialList />} />
          <Route path="/credentials/create" element={<CredentialCreate />} />
          <Route path="/credentials/:id/edit" element={<CredentialCreate />} />
          <Route path="/devices/discover" element={<DeviceDiscoverRoute />} />
          <Route path="/devices/connect" element={<DeviceConnect />} />
          <Route path="/devices/setup" element={<DeviceStatus />} />
          <Route path="/devices/network" element={<DeviceNetwork />} />
          <Route path="/devices/system-info" element={<DeviceSystemInfo />} />
          <Route path="/devices/security" element={<DeviceSecurity />} />
          <Route path="/devices/status" element={<Navigate to="/devices/setup" replace />} />
          {APP_ENV !== 'prod' && <Route path="/debug" element={<DebugTailwind />} />}
        </Route>
        <Route path="*" element={<Navigate to="/home" replace />} />
      </Routes>
    </BrowserRouter>
  )
}

function DeviceDiscoverRoute() {
  const transport = useMemo(() => new CapacitorBleTransport(), [])
  return <DeviceDiscover transport={transport} />
}
