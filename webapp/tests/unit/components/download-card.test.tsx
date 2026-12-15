import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

type ServerBuild =
  | { state: 'loading' }
  | { state: 'unavailable' }
  | { state: 'ready'; buildId?: string }

interface LocalStatus {
  mode: 'server' | 'daemon'
  server: {
    state: 'idle' | 'installing' | 'running' | 'failed'
    loopbackUrl?: string
    addresses: { url: string; type: string }[]
  }
}

const state = vi.hoisted(() => ({
  local: false,
  localStatus: null as LocalStatus | null,
  localError: null as string | null,
  serverBuild: { state: 'ready', buildId: '20260101000000-abcdef123456' } as ServerBuild,
  url: 'http://127.0.0.1:9630' as string | null,
}))

const toastMock = vi.hoisted(() => vi.fn())

vi.mock('sonner', () => ({ toast: toastMock }))
vi.mock('@/app/app-controller', () => ({
  useAppRuntime: () => ({ serverBuild: state.serverBuild }),
}))
vi.mock('@/hooks/use-local-runtime', () => ({
  useLocalRuntimeStatus: () => ({
    status: state.localStatus,
    error: state.localError,
    refresh: async () => true,
  }),
}))
vi.mock('@/services/local-runtime', () => ({
  hasLocalRuntime: () => state.local,
  resolveLocalServerUrl: (server: { loopbackUrl?: string }) =>
    server.loopbackUrl ?? 'http://127.0.0.1:9630',
}))
vi.mock('@/services/agent-client', () => ({
  getServerUrl: () => state.url,
}))
vi.mock('@/components/download-row', () => ({
  DownloadRow: ({ label, url }: { label: string; url: string }) => (
    <li data-testid="download-row">
      <span>{label}</span>
      <span>{url}</span>
    </li>
  ),
}))

import { DownloadCard } from '@/components/download-card'

function emptyRow() {
  return screen.getByText('下载安装包').closest('button') as HTMLElement
}

function localStatus(
  mode: 'server' | 'daemon',
  serverState: LocalStatus['server']['state'],
  addresses: string[] = [],
): LocalStatus {
  return {
    mode,
    server: {
      state: serverState,
      loopbackUrl: 'http://127.0.0.1:9630',
      addresses: addresses.map((url) => ({ url, type: 'wifi' })),
    },
  }
}

describe('DownloadCard', () => {
  beforeEach(() => {
    state.local = false
    state.localStatus = null
    state.localError = null
    state.serverBuild = { state: 'ready', buildId: '20260101000000-abcdef123456' }
    state.url = 'http://127.0.0.1:9630'
    toastMock.mockClear()
  })

  it('shows the two installers of the connected server build', () => {
    render(<DownloadCard />)
    expect(screen.getByText('安卓 App')).toBeInTheDocument()
    expect(screen.getByText('Windows 安装程序')).toBeInTheDocument()
    expect(
      screen.getByText(
        'http://127.0.0.1:9630/dl/20260101000000-abcdef123456/beecodeai-app-android.apk',
      ),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        'http://127.0.0.1:9630/dl/20260101000000-abcdef123456/beecodeai-setup-windows-x64.zip',
      ),
    ).toBeInTheDocument()
  })

  it('renders on the host edition and uses the reachable address', () => {
    state.local = true
    state.localStatus = localStatus('server', 'running', ['http://192.0.2.10:9630'])
    render(<DownloadCard />)
    expect(screen.getByText('安卓 App')).toBeInTheDocument()
    expect(
      screen.getByText(
        'http://192.0.2.10:9630/dl/20260101000000-abcdef123456/beecodeai-app-android.apk',
      ),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        'http://192.0.2.10:9630/dl/20260101000000-abcdef123456/beecodeai-setup-windows-x64.zip',
      ),
    ).toBeInTheDocument()
  })

  it('falls back to loopback when the host has no reachable address', () => {
    state.local = true
    state.localStatus = localStatus('server', 'running')
    render(<DownloadCard />)
    expect(
      screen.getByText(
        'http://127.0.0.1:9630/dl/20260101000000-abcdef123456/beecodeai-app-android.apk',
      ),
    ).toBeInTheDocument()
  })

  it('does not render in daemon mode', () => {
    state.local = true
    state.localStatus = localStatus('daemon', 'running')
    const { container } = render(<DownloadCard />)
    expect(container).toBeEmptyDOMElement()
  })

  it('does not render while the host mode is being read', () => {
    state.local = true
    state.localStatus = null
    const { container } = render(<DownloadCard />)
    expect(container).toBeEmptyDOMElement()
  })

  it('shows an error state when the host status cannot be read', () => {
    state.local = true
    state.localStatus = null
    state.localError = 'boom'
    render(<DownloadCard />)
    fireEvent.click(emptyRow())
    expect(toastMock).toHaveBeenCalledWith('读取本机状态失败，请到本机页重试。')
  })

  it('asks the host user to start the local service when it is not running', () => {
    state.local = true
    state.localStatus = localStatus('server', 'idle')
    state.serverBuild = { state: 'unavailable' }
    state.url = null
    render(<DownloadCard />)
    fireEvent.click(emptyRow())
    expect(toastMock).toHaveBeenCalledWith('启动本机服务后即可下载安装包。')
  })

  it('explains that the installers are still being fetched while loading', () => {
    state.serverBuild = { state: 'loading' }
    render(<DownloadCard />)
    expect(screen.getByText('暂无可下载的安装包')).toBeInTheDocument()
    fireEvent.click(emptyRow())
    expect(toastMock).toHaveBeenCalledWith('正在获取安装包信息。')
  })

  it('explains that installers come from the server when not connected', () => {
    state.serverBuild = { state: 'unavailable' }
    state.url = null
    render(<DownloadCard />)
    fireEvent.click(emptyRow())
    expect(toastMock).toHaveBeenCalledWith('安装包由服务器提供，连接服务器后即可下载。')
  })

  it('reports a server configuration problem when the build id is missing', () => {
    state.serverBuild = { state: 'ready' }
    render(<DownloadCard />)
    fireEvent.click(emptyRow())
    expect(toastMock).toHaveBeenCalledWith('服务器配置问题，暂时无法提供安装包。')
  })
})
