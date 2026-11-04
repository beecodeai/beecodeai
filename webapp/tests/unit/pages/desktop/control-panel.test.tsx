import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ControlPanel } from '@/pages/desktop/control-panel'

function renderPanel() {
  return render(
    <MemoryRouter>
      <ControlPanel />
    </MemoryRouter>,
  )
}

import type {
  ControlPlaneStatus,
  HostSettings,
  LocalServerStatus,
  SharingStatus,
  UpdateStatus,
} from '@/services/control-plane'

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  hostSettings: vi.fn(),
  updateStatus: vi.fn(),
  saveConfig: vi.fn(),
  setKeepAwake: vi.fn(),
  setRunAsAdmin: vi.fn(),
  startDaemon: vi.fn(),
  stopDaemon: vi.fn(),
  restartDaemon: vi.fn(),
  quitDaemon: vi.fn(),
  readLogs: vi.fn(),
  checkUpdate: vi.fn(),
  downloadUpdate: vi.fn(),
  applyUpdate: vi.fn(),
  localServerStatus: vi.fn(),
  localServerInstall: vi.fn(),
  localServerStop: vi.fn(),
  localServerStart: vi.fn(),
  saveLocalText: vi.fn(),
  openLocalServerWebview: vi.fn(),
  sharingStatus: vi.fn(),
  enableSharing: vi.fn(),
  disableSharing: vi.fn(),
  startIpHelper: vi.fn(),
  listenLocalServerLog: vi.fn(async () => () => undefined),
}))

vi.mock('@/services/control-plane', () => ({
  controlPlane: {
    status: mocks.status,
    hostSettings: mocks.hostSettings,
    updateStatus: mocks.updateStatus,
    saveConfig: mocks.saveConfig,
    setKeepAwake: mocks.setKeepAwake,
    setRunAsAdmin: mocks.setRunAsAdmin,
    startDaemon: mocks.startDaemon,
    stopDaemon: mocks.stopDaemon,
    restartDaemon: mocks.restartDaemon,
    quitDaemon: mocks.quitDaemon,
    readLogs: mocks.readLogs,
    checkUpdate: mocks.checkUpdate,
    downloadUpdate: mocks.downloadUpdate,
    applyUpdate: mocks.applyUpdate,
    localServerStatus: mocks.localServerStatus,
    localServerInstall: mocks.localServerInstall,
    localServerStop: mocks.localServerStop,
    localServerStart: mocks.localServerStart,
    openLocalServerWebview: mocks.openLocalServerWebview,
    sharingStatus: mocks.sharingStatus,
    enableSharing: mocks.enableSharing,
    disableSharing: mocks.disableSharing,
    startIpHelper: mocks.startIpHelper,
  },
  listenLocalServerLog: vi.fn(async () => () => undefined),
}))

vi.mock('@/plugins/file-download', () => ({
  saveLocalText: mocks.saveLocalText,
}))

const unconfigured: ControlPlaneStatus = {
  configured: false,
  server_url: null,
  computer_id: null,
  output: JSON.stringify({ health: false, taskState: 'Ready' }),
  register_state: null,
  startup_error: null,
  elevated: null,
  daemon_build_id: '20261028000000-installed-daemon',
}

const running: ControlPlaneStatus = {
  configured: true,
  server_url: 'http://server.example',
  computer_id: 3,
  output: JSON.stringify({ health: true, taskState: 'Running', buildId: 'daemon-running' }),
  register_state: 'registered',
  startup_error: null,
  elevated: true,
  daemon_build_id: 'daemon-running',
}

const starting: ControlPlaneStatus = {
  ...running,
  output: JSON.stringify({ health: false, taskState: 'Running' }),
  elevated: false,
}

const stopped: ControlPlaneStatus = {
  ...running,
  output: JSON.stringify({ health: false, taskState: 'Ready' }),
  elevated: null,
}

const deleted: ControlPlaneStatus = { ...running, register_state: 'deleted' }
const deleting: ControlPlaneStatus = { ...running, register_state: 'deleting' }
const blocked: ControlPlaneStatus = { ...running, register_state: 'blocked' }
const superseded: ControlPlaneStatus = { ...running, register_state: 'superseded' }

const supportedSettings: HostSettings = {
  supported: true,
  keepAwake: true,
  runAsAdmin: false,
  canRunAsAdmin: true,
}

const feedReady: UpdateStatus = {
  currentVersion: '1.20261028.112352',
  pendingVersion: null,
  supported: true,
  reason: null,
  feedConfigured: true,
  feedReason: null,
  feedErrorKind: null,
}

const localServerInstalled: LocalServerStatus = {
  platform: 'win32',
  supported: true,
  ready: true,
  guidance: '',
  wsl: { available: true, distro: 'Ubuntu-24.04', stopped: false },
  docker: { found: true, running: true, compose: true, detail: '' },
  installed: true,
  running: true,
  initialized: true,
  serverBuildId: 'build',
  publicUrl: 'http://localhost:9630',
  localOnly: true,
  bootstrapCode: '123456',
  deployment: 'v6',
  envPath: 'C:\\BeeCodeAI\\config\\deploy.env',
  error: null,
}

const sharingOff: SharingStatus = {
  supported: true,
  visible: true,
  enabled: false,
  state: 'off',
  listenPort: 9630,
  lanUrl: null,
  firewallAllowed: false,
  blockedByRule: false,
  iphlpsvcRunning: true,
  serverPresent: true,
  error: null,
}
beforeEach(() => {
  window.sessionStorage.clear()
  vi.clearAllMocks()
  mocks.status.mockResolvedValue(running)
  mocks.localServerStatus.mockResolvedValue(localServerInstalled)
  mocks.sharingStatus.mockResolvedValue(sharingOff)
  mocks.hostSettings.mockResolvedValue(supportedSettings)
  mocks.updateStatus.mockResolvedValue(feedReady)
  mocks.saveConfig.mockResolvedValue('ok')
  mocks.setKeepAwake.mockResolvedValue(undefined)
  mocks.setRunAsAdmin.mockResolvedValue('ok')
  mocks.startDaemon.mockResolvedValue('ok')
  mocks.stopDaemon.mockResolvedValue('ok')
  mocks.restartDaemon.mockResolvedValue('ok')
  mocks.quitDaemon.mockResolvedValue(undefined)
  mocks.readLogs.mockResolvedValue({ dir: 'C:\\Users\\x\\logs', files: [] })
  mocks.checkUpdate.mockResolvedValue({ availableVersion: null })
  mocks.downloadUpdate.mockResolvedValue({ version: '1.20261029.153012' })
  mocks.applyUpdate.mockResolvedValue(undefined)
  mocks.saveLocalText.mockResolvedValue('beecodeai-logs-20261028-221000.txt')
})

describe('ControlPanel 页面四态', () => {
  it('未配置只显示版本 + 配置码 + 日志 + 退出，不显示运行状态/启停/版本更新', async () => {
    mocks.status.mockResolvedValue(unconfigured)
    renderPanel()

    expect(await screen.findByText('20261028000000-installed-daemon')).toBeInTheDocument()
    expect(screen.getByText('守护进程版本')).toBeInTheDocument()
    expect(screen.getByText('桌面版本')).toBeInTheDocument()
    expect(screen.getByText('配置码')).toBeInTheDocument()
    expect(screen.queryByText('运行状态')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '启动' })).not.toBeInTheDocument()
    expect(screen.queryByText('版本更新')).not.toBeInTheDocument()
  })

  it('读取状态失败显示失败卡与重试，不落进未配置布局', async () => {
    mocks.status.mockRejectedValue(new Error('ipc unavailable'))
    renderPanel()

    expect(await screen.findByText('读取本机状态失败。')).toBeInTheDocument()
    expect(screen.getByText(/ipc unavailable/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
    expect(screen.queryByText('配置码')).not.toBeInTheDocument()
    expect(screen.queryByText('守护进程版本')).not.toBeInTheDocument()
  })

  it('系统设置读取失败保留卡片并显示重试', async () => {
    mocks.hostSettings.mockRejectedValue(new Error('settings broken'))
    renderPanel()

    expect(await screen.findByText('读取系统设置失败。')).toBeInTheDocument()
    expect(screen.getByText('系统设置')).toBeInTheDocument()
    expect(screen.getByText(/settings broken/)).toBeInTheDocument()
    // 设置读不到就不渲染设置项；本机共享开关属于另一张卡，不该被这条断言误伤。
    expect(screen.queryByText('保持系统唤醒')).not.toBeInTheDocument()
  })

  it('仅本机且共享关闭时，提示怎么让其他设备连上来', async () => {
    renderPanel()

    expect(
      await screen.findByText(
        '只有这台电脑能访问。打开下面的「允许其他设备访问」，其他设备就能连上来。',
      ),
    ).toBeInTheDocument()
  })

  it('共享已开启时不再提示去打开开关', async () => {
    mocks.sharingStatus.mockResolvedValue({
      ...sharingOff,
      enabled: true,
      state: 'ready',
      firewallAllowed: true,
      lanUrl: 'http://192.0.2.24:9630',
    })
    renderPanel()

    expect(await screen.findByText('已配置')).toBeInTheDocument()
    // 共享开着时「只有这台电脑能访问」是错的，整句不该出现。
    expect(screen.queryByText(/只有这台电脑能访问/)).not.toBeInTheDocument()
  })

  it('读不到共享状态时不显示「未开启」，并给出原因', async () => {
    // 侧车丢了 + 采集失败：规则可能还开着端口，不能说未开启。
    mocks.sharingStatus.mockResolvedValue({
      ...sharingOff,
      state: 'unknown',
      error: 'HNetCfg.FwPolicy2 不可用',
    })
    renderPanel()

    expect(await screen.findByText('读不到共享状态')).toBeInTheDocument()
    expect(screen.queryByText('未开启')).not.toBeInTheDocument()
    expect(screen.getByText('HNetCfg.FwPolicy2 不可用')).toBeInTheDocument()
  })

  it('转发未就绪时说明原因，不显示「已配置」', async () => {
    mocks.sharingStatus.mockResolvedValue({
      ...sharingOff,
      enabled: true,
      state: 'relay-missing',
      firewallAllowed: true,
      lanUrl: 'http://192.0.2.24:9630',
    })
    renderPanel()

    expect(await screen.findByText('已开启，但没就绪')).toBeInTheDocument()
    expect(
      screen.getByText('转发未就绪（服务端没接管环回）。关闭共享后重启服务端，再重新开启。'),
    ).toBeInTheDocument()
    expect(screen.queryByText('已配置')).not.toBeInTheDocument()
  })
})

describe('ControlPanel 启停状态机', () => {
  it('运行中：停止可点、重启可点', async () => {
    renderPanel()
    const stop = await screen.findByRole('button', { name: '停止' })
    expect(stop).toBeEnabled()
    expect(screen.getByRole('button', { name: '重启' })).toBeEnabled()
  })

  it('正在启动：显示停止，重启禁用', async () => {
    mocks.status.mockResolvedValue(starting)
    renderPanel()
    expect(await screen.findByText('正在启动')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '停止' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '重启' })).toBeDisabled()
  })

  it('已停止：显示启动，重启禁用', async () => {
    mocks.status.mockResolvedValue(stopped)
    renderPanel()
    expect(await screen.findByText('已停止')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '启动' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '重启' })).toBeDisabled()
  })

  it('停止成功：进度弹窗出现后自动关闭', async () => {
    let finish: (value: string) => void = () => {}
    mocks.stopDaemon.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve
        }),
    )
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: '停止' }))

    expect(await screen.findByText('正在停止守护进程…')).toBeInTheDocument()
    finish('ok')
    await waitFor(() => expect(screen.queryByText('正在停止守护进程…')).not.toBeInTheDocument())
    expect(mocks.stopDaemon).toHaveBeenCalledTimes(1)
  })

  it('停止失败：弹窗显示具体错误，带复制与关闭', async () => {
    mocks.stopDaemon.mockRejectedValue(new Error('拒绝访问'))
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: '停止' }))

    expect(await screen.findByText('停止失败')).toBeInTheDocument()
    expect(screen.getByText('拒绝访问')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '复制错误信息' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '关闭' })).toBeInTheDocument()
  })

  it('停止服务并退出失败：弹窗显示退出失败，不静默', async () => {
    mocks.quitDaemon.mockRejectedValue(new Error('daemon stop failed'))
    renderPanel()

    fireEvent.click(await screen.findByRole('button', { name: '停止服务并退出' }))
    fireEvent.click(await screen.findByRole('button', { name: '确定退出' }))

    expect(await screen.findByText('退出失败')).toBeInTheDocument()
    expect(screen.getByText('daemon stop failed')).toBeInTheDocument()
  })
})

describe('ControlPanel 重新配置入口', () => {
  it('已配置默认收起、点按钮展开、保存成功后收起并清掉 removed 记忆', async () => {
    const { unmount } = renderPanel()

    expect(await screen.findByText('已连接')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: '重新配置' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新配置' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '重新配置' }))
    expect(screen.getByRole('heading', { name: '重新配置' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重新配置' })).not.toBeInTheDocument()

    fireEvent.change(screen.getByPlaceholderText('粘贴配置码（beecodeai_ 开头）'), {
      target: { value: 'beecodeai_new' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存并重启' }))

    await waitFor(() => expect(mocks.saveConfig).toHaveBeenCalledWith('beecodeai_new'))
    await waitFor(() =>
      expect(screen.queryByRole('heading', { name: '重新配置' })).not.toBeInTheDocument(),
    )
    expect(screen.getByRole('button', { name: '重新配置' })).toBeInTheDocument()

    unmount()
    mocks.status.mockResolvedValue({ ...stopped, register_state: null })
    renderPanel()
    expect(await screen.findByText('未连接（服务已停止）')).toBeInTheDocument()
    expect(screen.queryByText('已被移除（服务已停止）')).not.toBeInTheDocument()
  })

  it('普通已停止：连接文案准确，启动可用，重新配置按钮可见', async () => {
    mocks.status.mockResolvedValue(stopped)
    renderPanel()

    expect(await screen.findByText('未连接（服务已停止）')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '启动' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '重新配置' })).toBeInTheDocument()
  })

  it('老 daemon 不返回 register_state：按未连接处理，不假装重试', async () => {
    mocks.status.mockResolvedValue({ ...running, register_state: null })
    renderPanel()

    expect(await screen.findByText('未连接')).toBeInTheDocument()
    expect(screen.queryByText('未连接，正在自动重试')).not.toBeInTheDocument()
  })
})

describe('ControlPanel 已移除态', () => {
  it('删除后自动展开配置卡、无重新配置按钮，只留停止', async () => {
    mocks.status.mockResolvedValue(deleted)
    renderPanel()

    expect(await screen.findByText('已被移除')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '重新配置' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重新配置' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '停止' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: '启动' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重启' })).not.toBeInTheDocument()
    expect(
      screen.getByText('请到网页「电脑」里添加电脑，把新的配置码粘贴到这里。'),
    ).toBeInTheDocument()
  })

  it('已移除后停止：显示已被移除（服务已停止），没有启停按钮，配置卡仍展开', async () => {
    mocks.status.mockResolvedValue({
      ...deleted,
      output: JSON.stringify({ health: false, taskState: 'Ready' }),
    })
    renderPanel()

    expect(await screen.findByText('已被移除（服务已停止）')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '重新配置' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '启动' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重启' })).not.toBeInTheDocument()
  })

  it('会话内记住 removed：切走再回（重新挂载）仍自动展开', async () => {
    mocks.status.mockResolvedValue(deleted)
    const first = renderPanel()
    expect(await screen.findByText('已被移除')).toBeInTheDocument()
    first.unmount()

    mocks.status.mockResolvedValue({ ...stopped, register_state: null })
    renderPanel()
    expect(await screen.findByText('已被移除（服务已停止）')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '重新配置' })).toBeInTheDocument()
  })

  it('保存成功后电脑被移除：清掉旧成功提示，不同屏', async () => {
    mocks.status.mockResolvedValue(running)
    renderPanel()

    fireEvent.click(await screen.findByRole('button', { name: '重新配置' }))
    fireEvent.change(screen.getByPlaceholderText('粘贴配置码（beecodeai_ 开头）'), {
      target: { value: 'beecodeai_new' },
    })
    mocks.status.mockResolvedValue(deleted)
    fireEvent.click(screen.getByRole('button', { name: '保存并重启' }))

    expect(await screen.findByText('已被移除')).toBeInTheDocument()
    expect(screen.queryByText('配置已保存，守护进程已重启。')).not.toBeInTheDocument()
  })

  it('deleting 显示正在断开，配置卡自动展开，不给启停按钮', async () => {
    mocks.status.mockResolvedValue(deleting)
    renderPanel()

    expect(await screen.findByText('正在断开…')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '重新配置' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '启动' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重启' })).not.toBeInTheDocument()
  })
})

describe('ControlPanel 其他连接终态', () => {
  it('blocked：显示连接被拒绝，引导重新配置', async () => {
    mocks.status.mockResolvedValue(blocked)
    renderPanel()
    expect(await screen.findByText('连接被拒绝，请重新配置')).toBeInTheDocument()
  })

  it('superseded：显示已在另一处运行', async () => {
    mocks.status.mockResolvedValue(superseded)
    renderPanel()
    expect(await screen.findByText('这台电脑已在另一处运行')).toBeInTheDocument()
  })
})

describe('ControlPanel 提示就近', () => {
  it('检查更新无新版本：提示出现在版本更新卡内', async () => {
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: '检查更新' }))

    expect(await screen.findByText('已是最新版本')).toBeInTheDocument()
    expect(mocks.checkUpdate).toHaveBeenCalledTimes(1)
  })

  it('检查更新失败：错误显示在卡片里', async () => {
    mocks.checkUpdate.mockRejectedValue(new Error('network down'))
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: '检查更新' }))

    expect(await screen.findByText(/检查更新失败/)).toBeInTheDocument()
    expect(screen.getByText(/network down/)).toBeInTheDocument()
  })

  it('导出日志：有文件时组装文本并调用保存', async () => {
    mocks.readLogs.mockResolvedValue({
      dir: 'C:\\Users\\x\\logs',
      files: [{ name: 'daemon.log', size: 12, truncated: false, text: 'hello log\n' }],
    })
    renderPanel()

    fireEvent.click(await screen.findByRole('button', { name: '导出日志' }))

    await waitFor(() => expect(mocks.saveLocalText).toHaveBeenCalledTimes(1))
    const [text, filename] = mocks.saveLocalText.mock.calls[0] as [string, string]
    expect(text).toContain('艺爪编程日志导出')
    expect(text).toContain('daemon.log')
    expect(text).toContain('hello log')
    expect(filename).toMatch(/^beecodeai-logs-\d{8}-\d{6}\.txt$/)
    expect(await screen.findByText('已导出 beecodeai-logs-20261028-221000.txt')).toBeInTheDocument()
  })

  it('导出日志：没有日志文件时给出提示且不弹保存框', async () => {
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: '导出日志' }))

    expect(await screen.findByText('没有找到日志文件。')).toBeInTheDocument()
    expect(mocks.saveLocalText).not.toHaveBeenCalled()
  })
})

describe('ControlPanel 版本更新文案', () => {
  it('开发构建：显示中文说明，不出现英文技术错误', async () => {
    mocks.updateStatus.mockResolvedValue({
      ...feedReady,
      supported: false,
      reason: '当前为开发构建，不支持检查更新（This application is not properly installed）',
      feedConfigured: false,
      feedReason: null,
    })
    renderPanel()

    expect(await screen.findByText('当前是开发构建，不能自动更新。')).toBeInTheDocument()
    expect(screen.queryByText(/This application is not properly installed/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Daemon/)).not.toBeInTheDocument()
  })

  it('更新源地址无效：显示「更新源地址无效」，不显示“没读到服务器地址”', async () => {
    mocks.updateStatus.mockResolvedValue({
      ...feedReady,
      feedConfigured: false,
      feedReason: '更新源地址无效，无法检查更新',
      feedErrorKind: 'invalid',
    })
    renderPanel()

    expect(await screen.findByText('更新源地址无效，无法检查更新。')).toBeInTheDocument()
    expect(screen.queryByText('没有读到服务器地址，暂时无法检查更新。')).not.toBeInTheDocument()
  })

  it('未配置更新源：显示中文说明，不渲染 Rust 原文', async () => {
    mocks.updateStatus.mockResolvedValue({
      ...feedReady,
      feedConfigured: false,
      feedReason: '未配置 Server，无法检查更新',
      feedErrorKind: 'missing',
    })
    renderPanel()

    expect(await screen.findByText('没有读到服务器地址，暂时无法检查更新。')).toBeInTheDocument()
    expect(screen.queryByText(/未配置 Server/)).not.toBeInTheDocument()
  })
})

describe('ControlPanel 管理员告警', () => {
  it('运行中且未提权：提示点重启', async () => {
    mocks.status.mockResolvedValue({ ...running, elevated: false })
    mocks.hostSettings.mockResolvedValue({ ...supportedSettings, runAsAdmin: true })
    renderPanel()

    expect(await screen.findByText(/先点上面的「重启」/)).toBeInTheDocument()
  })

  it('正在启动且未提权：提示等启动完成后点重启', async () => {
    mocks.status.mockResolvedValue({ ...starting, elevated: false })
    mocks.hostSettings.mockResolvedValue({ ...supportedSettings, runAsAdmin: true })
    renderPanel()

    expect(await screen.findByText(/等它启动完成后点「重启」/)).toBeInTheDocument()
  })
})

describe('ControlPanel 已删除的入口', () => {
  it('没有查看详情、修复管理员权限按钮', async () => {
    renderPanel()
    await screen.findByText('运行状态')

    expect(screen.queryByText('查看详情')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '修复管理员权限' })).not.toBeInTheDocument()
  })
})

const localServerStopped: LocalServerStatus = {
  ready: true,
  guidance: '',
  wsl: { available: true, distro: 'Ubuntu-24.04', stopped: false },
  docker: { found: true, running: true, compose: true, detail: '' },
  installed: true,
  running: false,
  initialized: false,
  serverBuildId: 'build-1',
  publicUrl: 'http://localhost:9630',
  localOnly: true,
  bootstrapCode: 'ABCD1234',
  deployment: 'default',
  error: null,
}

describe('ControlPanel 本机服务端启停', () => {
  it('已安装未运行：给「启动」，不给会切服务器的「打开管理界面」', async () => {
    mocks.localServerStatus.mockResolvedValue(localServerStopped)
    renderPanel()

    expect(await screen.findByRole('button', { name: '启动' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: '打开管理界面' })).not.toBeInTheDocument()
  })

  it('Docker 未运行时仍能点「启动」，也不再让用户先去手动启动 Docker', async () => {
    mocks.localServerStatus.mockResolvedValue({
      ...localServerStopped,
      ready: false,
      guidance: 'Docker 没在运行。先启动 Docker Desktop 或 OrbStack，再点「重新检测」。',
      docker: { ...localServerStopped.docker, running: false, detail: 'Docker 已安装，但没有运行' },
    })
    renderPanel()

    expect(await screen.findByRole('button', { name: '启动' })).toBeEnabled()
    expect(screen.getByText('服务端没有在运行。启动通常需要几秒到几十秒。')).toBeInTheDocument()
    expect(
      screen.queryByText('Docker 没在运行。先启动 Docker Desktop 或 OrbStack，再点「重新检测」。'),
    ).not.toBeInTheDocument()
  })

  it('点「启动」调用 localServerStart', async () => {
    mocks.localServerStatus.mockResolvedValue(localServerStopped)
    mocks.localServerStart.mockResolvedValue({ ...localServerStopped, running: true })
    renderPanel()

    fireEvent.click(await screen.findByRole('button', { name: '启动' }))
    await waitFor(() => expect(mocks.localServerStart).toHaveBeenCalledOnce())
  })

  it('运行中：只给「打开管理界面」', async () => {
    mocks.localServerStatus.mockResolvedValue({ ...localServerStopped, running: true })
    renderPanel()

    expect(await screen.findByRole('button', { name: '打开管理界面' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '启动' })).not.toBeInTheDocument()
  })
})

// WSL 被系统回收：探测不进 WSL，读不到安装状态，界面只能说清「已随 WSL 停止」。
const localServerWslStopped: LocalServerStatus = {
  ...localServerStopped,
  ready: false,
  guidance: '本机服务端跟着 WSL 一起停了。点「启动」会重新拉起 WSL 并启动服务端。',
  wsl: { available: true, distro: 'Ubuntu-24.04', stopped: true },
  docker: { found: false, running: false, compose: false, detail: 'WSL 已停止' },
  installed: false,
  running: false,
  serverBuildId: null,
  bootstrapCode: null,
}

describe('ControlPanel WSL 停止', () => {
  it('状态说「已随 WSL 停止」，Docker 不谎称未安装，只给「启动」', async () => {
    mocks.localServerStatus.mockResolvedValue(localServerWslStopped)
    renderPanel()

    expect(await screen.findByText('已随 WSL 停止')).toBeInTheDocument()
    expect(screen.getByText('未运行')).toBeInTheDocument()
    expect(screen.queryByText('未安装')).not.toBeInTheDocument()
    expect(screen.getByText(/跟着 WSL 一起停了/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '启动' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: '重新安装' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '一键安装' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重新检测' })).not.toBeInTheDocument()
  })

  it('点「启动」调 localServerStart，回来后换成运行中的界面', async () => {
    // 启动成功后组件会自己再刷一次状态：第一次是停止态，之后是运行中。
    mocks.localServerStatus
      .mockResolvedValueOnce(localServerWslStopped)
      .mockResolvedValue({ ...localServerStopped, running: true })
    mocks.localServerStart.mockResolvedValue({ ...localServerStopped, running: true })
    renderPanel()

    fireEvent.click(await screen.findByRole('button', { name: '启动' }))
    await waitFor(() => expect(mocks.localServerStart).toHaveBeenCalledOnce())
    expect(await screen.findByRole('button', { name: '打开管理界面' })).toBeInTheDocument()
  })
})
