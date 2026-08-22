import { useMemo } from 'react'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router'
import { AppController } from './app/app-controller'
import { BootstrapGate } from './app/bootstrap-gate'
import { PlatformShell } from './app/platform-shell'
import { CapacitorBleTransport } from './features/provisioning/ble/capacitor-transport'
import { AgentCreate } from './pages/agents/create'
import { AgentDetail } from './pages/agents/detail'
import { AgentsList } from './pages/agents/list'
import { AgentMemories, RepoMemories } from './pages/agents/memories'
import { CollectionCreate } from './pages/collections/create'
import { CollectionDetail } from './pages/collections/detail'
import { CollectionsList } from './pages/collections/list'
import { ComputerCreate } from './pages/computers/create'
import { ComputerDetail } from './pages/computers/detail'
import { ComputersList } from './pages/computers/list'
import { ComputerResourcesPage } from './pages/computers/resources'
import { ResourcesHome } from './pages/computers/resources-home'
import { CredentialCreate } from './pages/credentials/create'
import { CredentialList } from './pages/credentials/list'
import { DeviceConnect } from './pages/devices/connect'
import { DeviceDiscover } from './pages/devices/discover'
import { DeviceInstall } from './pages/devices/install'
import { Models } from './pages/models'
import { ProviderCreate } from './pages/providers/create'
import { ProviderEdit } from './pages/providers/edit'
import { RepoCreate } from './pages/repos/create'
import { RepoDetail } from './pages/repos/detail'
import { ReposList } from './pages/repos/list'
import { TabsLayout } from './pages/tabs-layout'
import { TaskCreate } from './pages/tasks/create'
import { TaskDetail } from './pages/tasks/detail'
import { TaskEdit } from './pages/tasks/edit'
import { SessionDetail } from './pages/tasks/session-detail'
import { UsagePage } from './pages/usage'
import { VersionPage } from './pages/version'

export function ProductRoutes() {
  return (
    <Routes>
      <Route path="/" element={<Navigate to="/home" replace />} />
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
      <Route path="/repos/:id/memories" element={<RepoMemories />} />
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
      <Route path="/resources" element={<ResourcesHome />} />
      <Route path="/resources/:computerId" element={<ComputerResourcesPage />} />
      <Route path="/devices/discover" element={<DeviceDiscoverRoute />} />
      <Route path="/devices/connect" element={<DeviceConnect />} />
      <Route path="/devices/install" element={<DeviceInstall />} />
      <Route path="*" element={<Navigate to="/home" replace />} />
    </Routes>
  )
}

export function AppRoutes() {
  return (
    <Routes>
      <Route path="/version" element={<VersionPage />} />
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
  return (
    <BrowserRouter>
      <AppController>
        <PlatformShell>
          <AppRoutes />
        </PlatformShell>
      </AppController>
    </BrowserRouter>
  )
}
function DeviceDiscoverRoute() {
  const transport = useMemo(() => new CapacitorBleTransport(), [])
  return <DeviceDiscover transport={transport} />
}
