import { useMemo } from 'react'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router'
import { ErrorScreen } from './components/error-screen'
import { LoadingScreen } from './components/loading-screen'
import { CapacitorBleTransport } from './features/provisioning/ble/capacitor-transport'
import { useProvisioningLifecycle } from './features/provisioning/lifecycle'
import { useAppState } from './hooks/use-app-state'
import { ComputerCreate } from './pages/computers/create'
import { ComputerDetail } from './pages/computers/detail'
import { ComputersList } from './pages/computers/list'
import { DeviceConnect } from './pages/devices/connect'
import { DeviceDiscover } from './pages/devices/discover'
import { DeviceNetwork } from './pages/devices/network'
import { DeviceSecurity, DeviceStatus, DeviceSystemInfo } from './pages/devices/status'
import { Layout } from './pages/layout'
import { SetupScreen } from './pages/setup'
import { clearServerUrl } from './services/server-url'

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
      <Routes>
        <Route path="/" element={<Navigate to="/computers" replace />} />
        <Route element={<Layout />}>
          <Route path="/computers" element={<ComputersList />} />
          <Route path="/computers/create" element={<ComputerCreate />} />
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
          <Route path="/devices/discover" element={<DeviceDiscoverRoute />} />
          <Route path="/devices/connect" element={<DeviceConnect />} />
          <Route path="/devices/setup" element={<DeviceStatus />} />
          <Route path="/devices/network" element={<DeviceNetwork />} />
          <Route path="/devices/system-info" element={<DeviceSystemInfo />} />
          <Route path="/devices/security" element={<DeviceSecurity />} />
        </Route>
        <Route path="*" element={<Navigate to="/computers" replace />} />
      </Routes>
    </BrowserRouter>
  )
}
function DeviceDiscoverRoute() {
  const transport = useMemo(() => new CapacitorBleTransport(), [])
  return <DeviceDiscover transport={transport} />
}
