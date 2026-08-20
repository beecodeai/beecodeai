import { useAppRuntime } from '@/app/app-controller'
import { ErrorScreen } from '@/components/error-screen'
import { LoadingScreen } from '@/components/loading-screen'
import { SetupScreen } from '@/pages/setup'
import { clearServerUrl } from '@/services/server-url'

interface BootstrapGateProps {
  children: React.ReactNode
}

export function BootstrapGate({ children }: BootstrapGateProps) {
  const { status, error, retry, handleSetupComplete } = useAppRuntime()
  if (status === 'setup') return <SetupScreen onComplete={handleSetupComplete} />
  if (status === 'loading' || status === 'init') return <LoadingScreen />
  if (status === 'error') {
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
  }
  return children
}
