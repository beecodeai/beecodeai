import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  local: false,
  serverBuild: { state: 'ready', buildId: '20260101000000-abcdef123456' } as
    | { state: 'loading' }
    | { state: 'unavailable' }
    | { state: 'ready'; buildId?: string },
  url: 'http://127.0.0.1:9630' as string | null,
}))

const toastMock = vi.hoisted(() => vi.fn())

vi.mock('sonner', () => ({ toast: toastMock }))
vi.mock('@/app/app-controller', () => ({
  useAppRuntime: () => ({ serverBuild: state.serverBuild }),
}))
vi.mock('@/services/local-runtime', () => ({
  hasLocalRuntime: () => state.local,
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

describe('DownloadCard', () => {
  beforeEach(() => {
    state.local = false
    state.serverBuild = { state: 'ready', buildId: '20260101000000-abcdef123456' }
    state.url = 'http://127.0.0.1:9630'
    toastMock.mockClear()
  })

  it('does not render on the host edition', () => {
    state.local = true
    const { container } = render(<DownloadCard />)
    expect(container).toBeEmptyDOMElement()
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
        'http://127.0.0.1:9630/dl/20260101000000-abcdef123456/beecodeai-setup-windows-x64.exe',
      ),
    ).toBeInTheDocument()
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
