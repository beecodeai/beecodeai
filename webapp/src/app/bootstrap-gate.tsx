import { useNavigate } from 'react-router'
import { useAppRuntime } from '@/app/app-controller'
import { ErrorScreen } from '@/components/error-screen'
import { LoadingScreen } from '@/components/loading-screen'
import { HumanAuthScreen } from '@/pages/human-auth'
import { LocalPage } from '@/pages/local/page'
import { SetupScreen } from '@/pages/setup'
import { hasLocalRuntime, isLocalServerUrl } from '@/services/local-runtime'
import { getServerUrl } from '@/services/server-url'
import { isTauri } from '@/utils/platform'

interface BootstrapGateProps {
  children: React.ReactNode
}

export function BootstrapGate({ children }: BootstrapGateProps) {
  const runtime = useAppRuntime()
  const navigate = useNavigate()
  const local = hasLocalRuntime()
  // 有本机控制面的客户端：手机服务端版落本机页，桌面落本机控制面。错误页的第二动作
  // 只做导航，不再从错误页发起换服务器这类变更。
  const controlPath = local ? '/local' : isTauri() ? '/desktop' : null
  const { status, error, retry } = runtime
  if (status === 'setup') {
    // 主机版没有「选服务器」这一步：打开就是本机页，启动服务后自动进业务。
    // 标准版没有本机能力，照旧进地址输入；桌面版保留本机 / 连接已有服务器两个入口。
    if (local) return <LocalPage standalone />
    return (
      <SetupScreen
        onConnect={runtime.connectServer}
        onCancel={runtime.setupCanGoBack ? runtime.cancelServerSwitch : undefined}
      />
    )
  }
  if (status === 'loading' || status === 'init') return <LoadingScreen />
  if (status === 'bootstrap' || status === 'login') {
    return (
      <HumanAuthScreen
        runtime={runtime}
        onOpenLocal={local ? () => navigate('/local') : undefined}
      />
    )
  }
  if (status === 'error') {
    // 本机服务不可达（服务被停、进程被杀、手机重启）时直接落本机页：
    // 启动 / 重试 / 离开都在那里，不让用户以为要换服务器。远程服务器仍走通用错误页。
    if (local && isLocalServerUrl(getServerUrl())) return <LocalPage standalone />
    return (
      <ErrorScreen
        error={error || '未知错误'}
        onRetry={retry}
        secondaryLabel={controlPath ? '去本机页面' : '更换服务器'}
        secondaryIcon={controlPath ? 'monitor' : 'server'}
        onSecondary={controlPath ? () => navigate(controlPath) : runtime.switchServer}
      />
    )
  }
  return children
}
