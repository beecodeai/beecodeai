import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ControlPanel } from '@/pages/desktop/control-panel'
import type { ControlPlaneStatus, UpdateStatus } from '@/services/control-plane'

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  updateStatus: vi.fn(),
  saveConfig: vi.fn(),
  hostSettings: vi.fn(),
  setKeepAwake: vi.fn(),
  setRunAsAdmin: vi.fn(),
  repairDaemon: vi.fn(),
  restartDaemon: vi.fn(),
}))

vi.mock('@/services/control-plane', () => ({
  controlPlane: {
    status: mocks.status,
    updateStatus: mocks.updateStatus,
    saveConfig: mocks.saveConfig,
    startDaemon: vi.fn(),
    stopDaemon: vi.fn(),
    restartDaemon: mocks.restartDaemon,
    quitDaemon: vi.fn(),
    hostSettings: mocks.hostSettings,
    setKeepAwake: mocks.setKeepAwake,
    setRunAsAdmin: mocks.setRunAsAdmin,
    repairDaemon: mocks.repairDaemon,
    checkUpdate: vi.fn(),
    downloadUpdate: vi.fn(),
    applyUpdate: vi.fn(),
  },
}))

const unconfigured: ControlPlaneStatus = {
  configured: false,
  server_url: null,
  computer_id: null,
  output: '',
  register_state: null,
  startup_error: null,
  elevated: null,
}

const connected: ControlPlaneStatus = {
  configured: true,
  server_url: 'http://server.example',
  computer_id: 1,
  output: JSON.stringify({ health: true, taskState: 'Running', buildId: 'daemon-1' }),
  register_state: 'registered',
  startup_error: null,
  elevated: null,
}

const feedMissing: UpdateStatus = {
  currentVersion: '1.0.0',
  pendingVersion: null,
  supported: true,
  reason: null,
  feedConfigured: false,
  feedReason: '未配置 Server，无法检查更新',
}

const feedReady: UpdateStatus = {
  ...feedMissing,
  feedConfigured: true,
  feedReason: null,
}

describe('ControlPanel 桌面更新与状态区刷新', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.status.mockResolvedValue(unconfigured)
    mocks.updateStatus.mockResolvedValue(feedMissing)
    mocks.saveConfig.mockResolvedValue('ok')
    mocks.hostSettings.mockResolvedValue({
      supported: false,
      keepAwake: true,
      runAsAdmin: false,
      canRunAsAdmin: false,
    })
    mocks.setKeepAwake.mockResolvedValue(undefined)
    mocks.setRunAsAdmin.mockResolvedValue('ok')
    mocks.repairDaemon.mockResolvedValue('ok')
    mocks.restartDaemon.mockResolvedValue('ok')
  })

  it('页面打开后配置出现：下一次轮询时桌面更新随状态区刷新', async () => {
    vi.useFakeTimers()
    try {
      render(<ControlPanel />)
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(screen.getByText('未配置 Server，无法检查更新')).toBeInTheDocument()

      mocks.status.mockResolvedValue(connected)
      mocks.updateStatus.mockResolvedValue(feedReady)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4000)
      })

      expect(screen.getByText('http://server.example')).toBeInTheDocument()
      expect(screen.getByText('检查更新')).toBeInTheDocument()
      expect(screen.queryByText('未配置 Server，无法检查更新')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('保存配置成功后，桌面更新与状态区在同一次动作刷新中更新', async () => {
    render(<ControlPanel />)
    await screen.findByText('未配置 Server，无法检查更新')

    mocks.status.mockResolvedValue(connected)
    mocks.updateStatus.mockResolvedValue(feedReady)
    fireEvent.change(screen.getByPlaceholderText('粘贴 beecodeai_ 开头的安装配置'), {
      target: { value: 'beecodeai_test_config' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存并重启' }))

    expect(await screen.findByText('检查更新', {}, { timeout: 2000 })).toBeInTheDocument()
    expect(screen.getByText('http://server.example')).toBeInTheDocument()
    expect(mocks.updateStatus).toHaveBeenCalledTimes(2)
  })

  it('更新状态读取失败后，下一次轮询自动恢复并保留重试入口', async () => {
    vi.useFakeTimers()
    try {
      mocks.status.mockResolvedValue(connected)
      mocks.updateStatus.mockRejectedValueOnce(new Error('ipc unavailable'))
      render(<ControlPanel />)
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(screen.getByText(/读取更新状态失败：/)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()

      mocks.updateStatus.mockResolvedValue(feedReady)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4000)
      })

      expect(screen.getByText('检查更新')).toBeInTheDocument()
      expect(screen.queryByText(/读取更新状态失败：/)).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('ControlPanel Windows 系统设置', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.status.mockResolvedValue({ ...connected, elevated: false })
    mocks.updateStatus.mockResolvedValue(feedReady)
    mocks.hostSettings.mockResolvedValue({
      supported: true,
      keepAwake: true,
      runAsAdmin: false,
      canRunAsAdmin: true,
    })
    mocks.setKeepAwake.mockResolvedValue(undefined)
    mocks.setRunAsAdmin.mockResolvedValue('ok')
    mocks.repairDaemon.mockResolvedValue('ok')
    mocks.restartDaemon.mockResolvedValue('ok')
  })

  it('默认显示标准权限；关闭保持唤醒只写设置、不重启', async () => {
    render(<ControlPanel />)
    expect(await screen.findByText('标准')).toBeInTheDocument()
    expect(screen.getAllByRole('switch')).toHaveLength(2)

    fireEvent.click(screen.getAllByRole('switch')[0])

    await waitFor(() => expect(mocks.setKeepAwake).toHaveBeenCalledWith(false))
    expect(mocks.restartDaemon).not.toHaveBeenCalled()
  })

  it('标准用户禁用管理员开关并提示加入 Administrators', async () => {
    mocks.hostSettings.mockResolvedValue({
      supported: true,
      keepAwake: true,
      runAsAdmin: false,
      canRunAsAdmin: false,
    })
    render(<ControlPanel />)

    expect(await screen.findByText(/当前 Windows 用户不是管理员组成员/)).toBeInTheDocument()
    expect(screen.getAllByRole('switch')[1]).toBeDisabled()
  })

  it('标准用户但任务要求管理员时只提示，不显示死按钮', async () => {
    mocks.hostSettings.mockResolvedValue({
      supported: true,
      keepAwake: true,
      runAsAdmin: true,
      canRunAsAdmin: false,
    })
    render(<ControlPanel />)

    expect(
      await screen.findByText(/后台服务要求管理员权限，但当前 Windows 用户不在 Administrators 组/),
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '修复管理员权限' })).not.toBeInTheDocument()
  })

  it('管理员模式开启但实际受限时显示告警并修复', async () => {
    mocks.hostSettings.mockResolvedValue({
      supported: true,
      keepAwake: true,
      runAsAdmin: true,
      canRunAsAdmin: true,
    })
    render(<ControlPanel />)

    expect(await screen.findByText('受限')).toBeInTheDocument()
    expect(screen.getByText(/管理员模式已开启，但后台服务当前不是管理员权限/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '修复管理员权限' }))
    await waitFor(() => expect(mocks.repairDaemon).toHaveBeenCalled())
  })
})
