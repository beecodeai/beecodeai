/**
 * 安装面板单测：一行安装命令、Windows 安装程序链接、离线安装与等待上线。
 * 安装命令由 Server 返回，前端只渲染，不再本地拼接。
 */

import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { installAppDiagnostics } from '@/utils/app-diagnostics'

const { copy, installConfig, status } = vi.hoisted(() => ({
  copy: vi.fn(),
  installConfig: vi.fn(),
  status: vi.fn(),
}))

vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy, copied: false }),
}))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ computer: { installConfig, status } }),
  getServerUrl: () => 'http://browser.test:9630',
}))

import { InstallPanel } from '@/pages/computers/install-panel'

const BUILD = '20260816051456-6a335a4155d9'
const daemonInstallConfig = 'beecodeai_eyJzZXJ2ZXJVcmwiOiJodHRwOi8vc2VydmVyIiwibmNvbXB1dGVySWQiOjd9'
const installCommand = {
  posix: `curl -fsSL 'http://server.tailnet.test:9630/dl/${BUILD}/install.sh' -o /tmp/beecodeai-install.sh && bash /tmp/beecodeai-install.sh --server 'http://server.tailnet.test:9630' --build '${BUILD}' --config '${daemonInstallConfig}' --deployment 'v7'`,
  windows: `iwr 'http://server.tailnet.test:9630/dl/${BUILD}/install.ps1' -OutFile $env:TEMP\\beecodeai-install.ps1; & $env:TEMP\\beecodeai-install.ps1 -Server 'http://server.tailnet.test:9630' -Build '${BUILD}' -Config '${daemonInstallConfig}'`,
}
const result = {
  computerId: 7,
  serverUrl: 'http://server.tailnet.test:9630',
  daemonInstallConfig,
  expiresAt: Date.now() + 24 * 60 * 60 * 1000,
  buildId: BUILD,
  installCommand,
}
const posixCommand = installCommand.posix
const windowsCommand = installCommand.windows

function statusBody(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    computerId: 7,
    online: false,
    instanceId: undefined,
    buildId: undefined,
    installedBuildId: null,
    latestBuildId: BUILD,
    versions: [BUILD],
    upToDate: false,
    platform: 'linux',
    arch: 'x64',
    syncStatus: null,
    lastError: null,
    lastSyncAt: null,
    ...overrides,
  }
}

describe('InstallPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    status.mockResolvedValue(statusBody())
  })

  it('renders the Server-supplied one-line POSIX and Windows commands', async () => {
    installConfig.mockResolvedValue(result)
    render(<InstallPanel computerId={7} />)

    expect(await screen.findByText(posixCommand)).toBeInTheDocument()
    expect(screen.getByText(windowsCommand)).toBeInTheDocument()
    expect(screen.getByText(new RegExp(`版本 ${BUILD}`))).toBeInTheDocument()
  })

  it('copies the POSIX and Windows commands verbatim', async () => {
    installConfig.mockResolvedValue(result)
    render(<InstallPanel computerId={7} />)
    await screen.findByText(posixCommand)

    fireEvent.click(screen.getByRole('button', { name: '复制安装命令' }))
    expect(copy).toHaveBeenCalledWith(posixCommand)
    fireEvent.click(screen.getByRole('button', { name: '复制 Windows 安装命令' }))
    expect(copy).toHaveBeenCalledWith(windowsCommand)
  })

  it('links the Windows installer from the browser-reachable Server base', async () => {
    installConfig.mockResolvedValue(result)
    render(<InstallPanel computerId={7} />)
    await screen.findByText(posixCommand)

    expect(screen.getByRole('link', { name: 'BeeCodeAI-Setup.exe' })).toHaveAttribute(
      'href',
      `http://browser.test:9630/dl/${BUILD}/BeeCodeAI-Setup.exe`,
    )
  })

  it('reveals offline package links on demand', async () => {
    installConfig.mockResolvedValue(result)
    render(<InstallPanel computerId={7} />)
    await screen.findByText(posixCommand)

    expect(screen.queryByRole('link', { name: 'Linux x64' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '离线安装' }))
    expect(screen.getByRole('link', { name: 'Linux x64' })).toHaveAttribute(
      'href',
      `http://browser.test:9630/dl/${BUILD}/beecodeai-linux-x64.tar.gz`,
    )
    expect(screen.getByRole('link', { name: 'macOS arm64' })).toBeInTheDocument()
  })

  it('polls computer/status and shows the online confirmation', async () => {
    installConfig.mockResolvedValue(result)
    status.mockResolvedValue(statusBody({ online: true }))
    render(<InstallPanel computerId={7} />)
    await screen.findByText(posixCommand)

    expect(await screen.findByText('电脑已上线，可以开始使用。')).toBeInTheDocument()
    expect(status).toHaveBeenCalledWith({ id: 7 })
  })

  it('shows the waiting state while the computer is offline', async () => {
    installConfig.mockResolvedValue(result)
    render(<InstallPanel computerId={7} />)
    await screen.findByText(posixCommand)

    expect(screen.getByText('正在等待电脑上线…')).toBeInTheDocument()
  })

  it('shows a Chinese fallback instead of the raw error and recovers after retry', async () => {
    installConfig.mockRejectedValueOnce(new Error('ENOENT: command not found'))
    render(<InstallPanel computerId={7} />)

    expect(await screen.findByText('获取安装配置失败，请稍后重试')).toBeInTheDocument()
    expect(screen.queryByText(/ENOENT/)).not.toBeInTheDocument()

    installConfig.mockResolvedValue(result)
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText(posixCommand)).toBeInTheDocument()
  })

  it('keeps the raw error in app diagnostics while the UI shows only the Chinese fallback', async () => {
    installAppDiagnostics()
    window.__APP_DIAGNOSTICS__?.clear()
    installConfig.mockRejectedValueOnce(new Error('ENOENT: no such file or directory'))
    render(<InstallPanel computerId={7} />)

    expect(await screen.findByText('获取安装配置失败，请稍后重试')).toBeInTheDocument()
    expect(screen.queryByText(/ENOENT/)).not.toBeInTheDocument()

    const reported = window.__APP_DIAGNOSTICS__?.getErrors() ?? []
    expect(reported.find((item) => item.message.includes('ENOENT'))).toBeDefined()
  })

  it('shows an explicit empty state when no artifact is available', async () => {
    installConfig.mockResolvedValue({ ...result, buildId: null, installCommand: null })
    status.mockResolvedValue(statusBody({ latestBuildId: null, versions: [] }))
    render(<InstallPanel computerId={7} />)

    expect(await screen.findByText(/暂无可用的安装包/)).toBeInTheDocument()
  })

  it('explains when the Server has no configured deployment code', async () => {
    installConfig.mockResolvedValue({ ...result, installCommand: null })
    render(<InstallPanel computerId={7} />)

    expect(await screen.findByText(/未配置部署代号/)).toBeInTheDocument()
  })

  it('does not offer an App download inside the install panel', async () => {
    installConfig.mockResolvedValue(result)
    render(<InstallPanel computerId={7} />)
    await screen.findByText(posixCommand)

    expect(screen.queryByRole('link', { name: /安卓|App/ })).not.toBeInTheDocument()
  })
})
