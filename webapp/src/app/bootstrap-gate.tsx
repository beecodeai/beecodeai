import { useAppRuntime } from '@/app/app-controller'
import { ErrorScreen } from '@/components/error-screen'
import { LoadingScreen } from '@/components/loading-screen'
import { HumanAuthScreen } from '@/pages/human-auth'
import { SetupScreen } from '@/pages/setup'
import { clearServerUrl } from '@/services/server-url'

interface BootstrapGateProps {
  children: React.ReactNode
}

export function BootstrapGate({ children }: BootstrapGateProps) {
  const runtime = useAppRuntime()
  const { status, error, retry, handleSetupComplete } = runtime
  if (status === 'setup') return <SetupScreen onComplete={handleSetupComplete} />
  if (status === 'loading' || status === 'init') return <LoadingScreen />
  if (status === 'bootstrap' || status === 'login') return <HumanAuthScreen runtime={runtime} />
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
