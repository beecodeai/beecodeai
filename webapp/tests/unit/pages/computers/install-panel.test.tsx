/**
 * 安装面板单测：POSIX 一行命令、Windows Setup + 配置码主路径、高级自动化命令折叠与等待上线。
 * 安装命令与配置码由 Server 返回，前端只渲染，不再本地拼接。
 */

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SdkError } from '@/lib/sdk/errors'
import { installAppDiagnostics } from '@/utils/app-diagnostics'

const { copy, installConfig, status, localRuntime } = vi.hoisted(() => ({
  copy: vi.fn(),
  installConfig: vi.fn(),
  status: vi.fn(),
  localRuntime: { enabled: false },
}))

vi.mock('@/utils/platform', () => ({
  isCapacitor: () => false,
}))
vi.mock('copy-to-clipboard', () => ({
  default: async (text: string) => {
    copy(text)
    return true
  },
}))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ computer: { installConfig, status } }),
  getServerUrl: () => 'http://browser.test:9630',
}))
vi.mock('@/services/local-runtime', () => ({
  hasLocalRuntime: () => localRuntime.enabled,
}))

import { useActionSheetStore } from '@/components/attachment-preview/action-sheet-store'
import { InstallPanel } from '@/pages/computers/install-panel'

const BUILD = '20260816051456-6a335a4155d9'
const SERVER = 'http://server.tailnet.test:9630'
const daemonInstallConfig = 'beecodeai_eyJzZXJ2ZXJVcmwiOiJodHRwOi8vc2VydmVyIiwibmNvbXB1dGVySWQiOjd9'
const installCommand = {
  posix: `curl -fsSL '${SERVER}/install.sh' -o /tmp/beecodeai.sh && bash /tmp/beecodeai.sh --config '${daemonInstallConfig}'`,
  windows: `iwr '${SERVER}/install.ps1' -OutFile $env:TEMP\\beecodeai-install.ps1 -UseBasicParsing; if ($?) { powershell -NoProfile -ExecutionPolicy Bypass -File $env:TEMP\\beecodeai-install.ps1 -Config '${daemonInstallConfig}' } else { throw '下载安装脚本失败' }`,
}
const result = {
  computerId: 7,
  expiresAt: Date.now() + 24 * 60 * 60 * 1000,
  buildId: BUILD,
  installOptions: [{ serverUrl: SERVER, daemonInstallConfig, installCommand }],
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
    useActionSheetStore.getState().close()
    status.mockResolvedValue(statusBody())
    // 用例中途失败也要复位，避免污染后续用例
    localRuntime.enabled = false
  })

  it('defaults to macOS/Linux and keeps Windows content behind the tab', async () => {
    installConfig.mockResolvedValue(result)
    render(<InstallPanel computerId={7} />)

    expect(await screen.findByText(posixCommand)).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'macOS / Linux' })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    expect(screen.getByRole('tab', { name: 'Windows' })).toHaveAttribute('aria-selected', 'false')
    // Windows 的下载/配置码/PowerShell 只在 Windows tab 出现
    expect(screen.queryByText(windowsCommand)).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: '下载艺爪编程安装程序.exe' }),
    ).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: 'Windows' }))
    expect(screen.getByText('第 1 步：下载安装程序')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '下载艺爪编程安装程序.exe' })).toBeInTheDocument()
    expect(screen.getByText(daemonInstallConfig)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '复制配置码' })).toBeInTheDocument()
    expect(screen.queryByText(windowsCommand)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /高级：自动化部署命令/ }))
    expect(screen.getByText(windowsCommand)).toBeInTheDocument()
  })

  it('copies the POSIX command, then the Windows config code and automation command', async () => {
    installConfig.mockResolvedValue(result)
    render(<InstallPanel computerId={7} />)
    await screen.findByText(posixCommand)

    fireEvent.click(screen.getByRole('button', { name: '复制命令' }))
    expect(await screen.findByRole('button', { name: '已复制' })).toBeInTheDocument()
    expect(copy).toHaveBeenCalledWith(posixCommand)

    fireEvent.click(screen.getByRole('tab', { name: 'Windows' }))
    fireEvent.click(screen.getByRole('button', { name: '复制配置码' }))
    await waitFor(() => expect(copy).toHaveBeenCalledWith(daemonInstallConfig))

    fireEvent.click(screen.getByRole('button', { name: /高级：自动化部署命令/ }))
    // 同屏的高级命令按钮各自独立状态：复制配置码成功不影响它
    expect(screen.getByRole('button', { name: '已复制' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '复制自动化命令' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '复制自动化命令' }))
    await waitFor(() => expect(copy).toHaveBeenCalledWith(windowsCommand))
  })

  it('opens the action sheet for the Windows installer from the Windows tab', async () => {
    installConfig.mockResolvedValue(result)
    render(<InstallPanel computerId={7} />)
    await screen.findByText(posixCommand)

    fireEvent.click(screen.getByRole('tab', { name: 'Windows' }))
    expect(screen.getByText(daemonInstallConfig)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '下载艺爪编程安装程序.exe' }))
    expect(useActionSheetStore.getState().target).toEqual({
      kind: 'link',
      // 下载基地址用默认项：这个面板的链接是给别的电脑用的，不跟着地址切换走。
      href: `${SERVER}/dl/${BUILD}/beecodeai-setup-windows-x64.exe`,
      label: '艺爪编程安装程序',
      filename: `艺爪编程安装程序-${BUILD}.exe`,
      actions: ['download', 'copy-link'],
    })
  })

  it('lists every configured address and switches command + config code without refetching', async () => {
    const lan = 'http://192.168.1.20:9630'
    const lanConfig = 'beecodeai_lan'
    const lanCommand = {
      posix: `curl -fsSL '${lan}/install.sh' -o /tmp/beecodeai.sh && bash /tmp/beecodeai.sh --config '${lanConfig}'`,
      windows: `iwr '${lan}/install.ps1' -OutFile $env:TEMP\\beecodeai-install.ps1 -UseBasicParsing`,
    }
    installConfig.mockResolvedValue({
      ...result,
      installOptions: [
        result.installOptions[0],
        { serverUrl: lan, daemonInstallConfig: lanConfig, installCommand: lanCommand },
      ],
    })
    render(<InstallPanel computerId={7} />)
    await screen.findByText(posixCommand)
    // 两个地址才出现地址行，默认显示第一项。
    expect(screen.getByRole('button', { name: new RegExp(SERVER) })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: new RegExp(SERVER) }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByText(lan))

    expect(await screen.findByText(lanCommand.posix)).toBeInTheDocument()
    expect(screen.queryByText(posixCommand)).not.toBeInTheDocument()
    expect(installConfig).toHaveBeenCalledTimes(1)

    // 配置码跟着选中项；下载链接仍用默认项（给别人用的地址）。
    fireEvent.click(screen.getByRole('tab', { name: 'Windows' }))
    expect(screen.getByText(lanConfig)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '下载艺爪编程安装程序.exe' }))
    expect(useActionSheetStore.getState().target?.href).toBe(
      `${SERVER}/dl/${BUILD}/beecodeai-setup-windows-x64.exe`,
    )
  })

  it('hides the address row when the Server offers a single address', async () => {
    installConfig.mockResolvedValue(result)
    render(<InstallPanel computerId={7} />)
    await screen.findByText(posixCommand)

    expect(screen.queryByRole('button', { name: /服务器地址/ })).not.toBeInTheDocument()
  })

  it('always renders the Android tab and links the host-version APK like the Windows installer', async () => {
    installConfig.mockResolvedValue(result)
    render(<InstallPanel computerId={7} />)
    await screen.findByText(posixCommand)

    fireEvent.click(screen.getByRole('tab', { name: '安卓' }))
    expect(screen.getByText('第 1 步：下载安卓主机版')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '下载安卓主机版' }))
    expect(useActionSheetStore.getState().target).toEqual({
      kind: 'link',
      href: `${SERVER}/dl/${BUILD}/beecodeai-app-android-server.apk`,
      label: '安卓主机版',
      filename: `艺爪编程主机-${BUILD}.apk`,
      actions: ['download', 'copy-link'],
    })
  })

  it('does not render the removed offline package links', async () => {
    installConfig.mockResolvedValue(result)
    render(<InstallPanel computerId={7} />)
    await screen.findByText(posixCommand)

    expect(screen.queryByText('离线安装')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Linux x64' })).not.toBeInTheDocument()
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

  it('shows the localized error with its code and recovers after retry', async () => {
    installConfig.mockRejectedValueOnce(
      new SdkError('获取安装配置失败，请稍后重试', 500, 'InternalError'),
    )
    render(<InstallPanel computerId={7} />)

    expect(
      await screen.findByText('获取安装配置失败，请稍后重试（错误码：InternalError）'),
    ).toBeInTheDocument()

    installConfig.mockResolvedValue(result)
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText(posixCommand)).toBeInTheDocument()
  })

  it('keeps the original error in app diagnostics while the UI shows the localized message', async () => {
    installAppDiagnostics()
    window.__APP_DIAGNOSTICS__?.clear()
    installConfig.mockRejectedValueOnce(
      new SdkError('获取安装配置失败，请稍后重试', 500, 'InternalError'),
    )
    render(<InstallPanel computerId={7} />)

    expect(
      await screen.findByText('获取安装配置失败，请稍后重试（错误码：InternalError）'),
    ).toBeInTheDocument()

    const reported = window.__APP_DIAGNOSTICS__?.getErrors() ?? []
    expect(reported.find((item) => item.message.includes('获取安装配置失败'))).toBeDefined()
  })

  it('shows the no-artifact state without a dead retry button', async () => {
    installConfig.mockResolvedValue({
      ...result,
      buildId: null,
      installOptions: result.installOptions.map((o) => ({ ...o, installCommand: null })),
    })
    status.mockResolvedValue(statusBody({ latestBuildId: null, versions: [] }))
    render(<InstallPanel computerId={7} />)

    expect(await screen.findByText(/这台服务器不提供安装包/)).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '安卓' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull()
  })

  it('主机版空态给出配置码，且不显示死「重试」', async () => {
    localRuntime.enabled = true
    installConfig.mockResolvedValue({
      ...result,
      buildId: null,
      installOptions: result.installOptions.map((o) => ({ ...o, installCommand: null })),
    })
    status.mockResolvedValue(statusBody({ latestBuildId: null, versions: [] }))
    render(<InstallPanel computerId={7} />)

    expect(
      await screen.findByText(/这台服务器不提供安装包。如果电脑上已经装好「艺爪编程」/),
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull()
    expect(screen.getByText(daemonInstallConfig, { exact: false })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '复制配置码' })).toBeInTheDocument()
    expect(screen.getByText(/配置码 24 小时内有效/)).toBeInTheDocument()
  })

  it('explains when the Server has no configured deployment code', async () => {
    installConfig.mockResolvedValue({
      ...result,
      installOptions: result.installOptions.map((o) => ({ ...o, installCommand: null })),
    })
    render(<InstallPanel computerId={7} />)

    expect(await screen.findByText(/服务端尚未完成配置/)).toBeInTheDocument()
  })

  it('does not offer an App download inside the install panel', async () => {
    installConfig.mockResolvedValue(result)
    render(<InstallPanel computerId={7} />)
    await screen.findByText(posixCommand)

    expect(screen.queryByRole('link', { name: /安卓|App/ })).not.toBeInTheDocument()
  })
})
