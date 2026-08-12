import { useMemo } from 'react'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router'
import { ErrorScreen } from './components/error-screen'
import { LoadingScreen } from './components/loading-screen'
import { CapacitorBleTransport } from './features/provisioning/ble/capacitor-transport'
import { useProvisioningLifecycle } from './features/provisioning/lifecycle'
import { useAppState } from './hooks/use-app-state'
import { AgentCreate } from './pages/agents/create'
import { AgentDetail } from './pages/agents/detail'
import { AgentsList } from './pages/agents/list'
import { AgentMemories } from './pages/agents/memories'
import { CollectionCreate } from './pages/collections/create'
import { CollectionDetail } from './pages/collections/detail'
import { CollectionsList } from './pages/collections/list'
import { ComputerCreate } from './pages/computers/create'
import { ComputerDetail } from './pages/computers/detail'
import { ComputersList } from './pages/computers/list'
import { CredentialCreate } from './pages/credentials/create'
import { CredentialList } from './pages/credentials/list'
import { DeviceConnect } from './pages/devices/connect'
import { DeviceDiscover } from './pages/devices/discover'
import { DeviceInstall } from './pages/devices/install'
import { Layout } from './pages/layout'
import { Models } from './pages/models'
import { ProviderCreate } from './pages/providers/create'
import { ProviderEdit } from './pages/providers/edit'
import { RepoCreate } from './pages/repos/create'
import { RepoDetail } from './pages/repos/detail'
import { ReposList } from './pages/repos/list'
import { SetupScreen } from './pages/setup'
import { TabsLayout } from './pages/tabs-layout'
import { TaskCreate } from './pages/tasks/create'
import { TaskDetail } from './pages/tasks/detail'
import { TaskEdit } from './pages/tasks/edit'
import { SessionDetail } from './pages/tasks/session-detail'
import { UsagePage } from './pages/usage'
import { clearServerUrl } from './services/server-url'

export function ProductRoutes() {
  return (
    <Routes>
      <Route path="/" element={<Navigate to="/computers" replace />} />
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
        <Route path="/agents/:id/memories" element={<AgentMemories />} />
        <Route path="/repos" element={<ReposList />} />
        <Route path="/repos/create" element={<RepoCreate />} />
        <Route path="/repos/:id" element={<RepoDetail />} />
        <Route path="/models" element={<Models />} />
        <Route path="/models/create" element={<ProviderCreate />} />
        <Route path="/models/:id/edit" element={<ProviderEdit />} />
        <Route path="/credentials" element={<CredentialList />} />
        <Route path="/credentials/create" element={<CredentialCreate />} />
        <Route path="/credentials/:id/edit" element={<CredentialCreate />} />
        <Route path="/collections" element={<CollectionsList />} />
        <Route path="/collections/create" element={<CollectionCreate />} />
        <Route path="/collections/:id" element={<CollectionDetail />} />
        <Route path="/usage" element={<UsagePage />} />
        <Route path="/computers" element={<ComputersList />} />
        <Route path="/computers/create" element={<ComputerCreate />} />
        <Route path="/computers/:computerId" element={<ComputerDetail />} />
        <Route path="/devices/discover" element={<DeviceDiscoverRoute />} />
        <Route path="/devices/connect" element={<DeviceConnect />} />
        <Route path="/devices/install" element={<DeviceInstall />} />
        <Route path="/devices/setup" element={<Navigate to="/devices/discover" replace />} />
        <Route path="/devices/network" element={<Navigate to="/devices/discover" replace />} />
        <Route path="/devices/system-info" element={<Navigate to="/devices/discover" replace />} />
        <Route path="/devices/security" element={<Navigate to="/devices/discover" replace />} />
      </Route>
      <Route path="*" element={<Navigate to="/computers" replace />} />
    </Routes>
  )
}

export default function App() {
  const { status, error, retry, handleSetupComplete } = useAppState()
  useProvisioningLifecycle()
  if (status === 'setup') return <SetupScreen onComplete={handleSetupComplete} />
  if (status === 'loading' || status === 'init') return <LoadingScreen />
  if (status === 'error')
    return (
      <ErrorScreen
        error={error || '未知错误'}
        onRetry={retry}
        onReconfigure={() => {
          clearServerUrl()
          window.location.reload()
        }}
      />
    )
  return (
    <BrowserRouter>
      <ProductRoutes />
    </BrowserRouter>
  )
}
function DeviceDiscoverRoute() {
  const transport = useMemo(() => new CapacitorBleTransport(), [])
  return <DeviceDiscover transport={transport} />
}
