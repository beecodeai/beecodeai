import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(),
  invoke: vi.fn(),
  getClient: vi.fn(),
  status: vi.fn(),
  saveConfig: vi.fn(),
  startDaemon: vi.fn(),
  getComputer: vi.fn(),
  listComputers: vi.fn(),
  createComputer: vi.fn(),
  installConfig: vi.fn(),
  hasLocalRuntime: vi.fn(),
  localStatus: vi.fn(),
  connectDaemon: vi.fn(),
}))

vi.mock('@/utils/platform', () => ({ isTauri: mocks.isTauri }))
vi.mock('@/services/tauri-invoke', () => ({ tauriInvoke: mocks.invoke }))
vi.mock('@/services/agent-client', () => ({ getClient: mocks.getClient }))
vi.mock('@/services/control-plane', () => ({
  controlPlane: {
    status: mocks.status,
    saveConfig: mocks.saveConfig,
    startDaemon: mocks.startDaemon,
    localServerStatus: mocks.invoke,
  },
}))
vi.mock('@/services/local-runtime', () => ({
  hasLocalRuntime: mocks.hasLocalRuntime,
  resolveLocalServerUrl: (server: { loopbackUrl?: string }) =>
    server.loopbackUrl ?? 'http://127.0.0.1:9630',
  localRuntime: {
    status: mocks.localStatus,
    connectDaemon: mocks.connectDaemon,
  },
}))

import { ensureLocalComputerAccess } from '@/services/local-computer'

describe('ensureLocalComputerAccess', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    mocks.isTauri.mockReturnValue(true)
    mocks.hasLocalRuntime.mockReturnValue(false)
    mocks.localStatus.mockResolvedValue(null)
    mocks.connectDaemon.mockResolvedValue(undefined)
    mocks.invoke.mockResolvedValue({ running: true, publicUrl: 'http://localhost:9630' })
    mocks.getClient.mockReturnValue({
      computer: {
        get: mocks.getComputer,
        list: mocks.listComputers,
        create: mocks.createComputer,
        installConfig: mocks.installConfig,
      },
    })
    mocks.status.mockResolvedValue({
      configured: true,
      server_url: 'http://localhost:9630',
      computer_id: 3,
      output: '',
    })
    mocks.saveConfig.mockResolvedValue('ok')
    mocks.startDaemon.mockResolvedValue('ok')
    mocks.getComputer.mockResolvedValue({ id: 3 })
    mocks.listComputers.mockResolvedValue([{ id: 3 }])
    mocks.installConfig.mockResolvedValue({
      installOptions: [
        {
          serverUrl: 'http://server.test:9630',
          daemonInstallConfig: 'beecodeai_cfg',
          installCommand: null,
        },
      ],
    })
  })

  it('does not provision a computer for a remote server', async () => {
    await ensureLocalComputerAccess('https://remote.example.test')
    expect(mocks.installConfig).not.toHaveBeenCalled()
    expect(mocks.saveConfig).not.toHaveBeenCalled()
  })

  it('reuses the cached computer and configures the daemon', async () => {
    localStorage.setItem('beecodeai.localComputerId:http://localhost:9630', '3')

    await ensureLocalComputerAccess('http://localhost:9630')

    expect(mocks.getComputer).toHaveBeenCalledWith({ id: 3 })
    expect(mocks.installConfig).toHaveBeenCalledWith({ id: 3 })
    expect(mocks.saveConfig).toHaveBeenCalledWith('beecodeai_cfg')
    expect(mocks.startDaemon).toHaveBeenCalledOnce()
  })

  it('reconfigures when the daemon points at another server', async () => {
    localStorage.setItem('beecodeai.localComputerId:http://localhost:9630', '3')
    mocks.status.mockResolvedValue({
      configured: true,
      server_url: 'http://other.example.test:9630',
      computer_id: 3,
      output: '',
    })

    await ensureLocalComputerAccess('http://localhost:9630')

    expect(mocks.installConfig).toHaveBeenCalledWith({ id: 3 })
    expect(mocks.saveConfig).toHaveBeenCalledWith('beecodeai_cfg')
  })

  it('uses the only existing computer when there is no cache', async () => {
    mocks.listComputers.mockResolvedValue([{ id: 7 }])
    mocks.status.mockResolvedValue({
      configured: false,
      server_url: null,
      computer_id: null,
      output: '',
    })

    await ensureLocalComputerAccess('http://127.0.0.1:9630')

    expect(mocks.installConfig).toHaveBeenCalledWith({ id: 7 })
    expect(localStorage.getItem('beecodeai.localComputerId:http://127.0.0.1:9630')).toBe('7')
  })

  it('does not start the daemon when it is already healthy', async () => {
    localStorage.setItem('beecodeai.localComputerId:http://localhost:9630', '3')
    mocks.status.mockResolvedValue({
      configured: true,
      server_url: 'http://127.0.0.1:9630',
      computer_id: 3,
      output: JSON.stringify({ health: true, taskState: 'Running' }),
    })

    await ensureLocalComputerAccess('http://localhost:9630')

    expect(mocks.installConfig).toHaveBeenCalledWith({ id: 3 })
    expect(mocks.startDaemon).not.toHaveBeenCalled()
  })

  it('does not reconfigure a configured Android daemon for the same server', async () => {
    mocks.isTauri.mockReturnValue(false)
    mocks.hasLocalRuntime.mockReturnValue(true)
    mocks.localStatus.mockResolvedValue({
      server: {
        state: 'running',
        loopbackUrl: 'http://127.0.0.1:9630',
        addresses: [{ url: 'http://192.168.1.10:9630', type: 'wifi' }],
      },
      daemon: { state: 'running', computerId: 3, serverUrl: 'http://192.168.1.10:9630' },
    })
    mocks.getComputer.mockResolvedValue({ id: 3, lastSeenAt: 1_700_000_000_000 })
    localStorage.setItem('beecodeai.localComputerId:http://127.0.0.1:9630', '3')

    await ensureLocalComputerAccess('http://127.0.0.1:9630')

    expect(mocks.getComputer).toHaveBeenCalledWith({ id: 3 })
    expect(mocks.installConfig).not.toHaveBeenCalled()
    expect(mocks.connectDaemon).not.toHaveBeenCalled()
  })

  it('重新下发配置：服务端从未见过这台电脑（本机库被重建，令牌是旧的）', async () => {
    mocks.isTauri.mockReturnValue(false)
    mocks.hasLocalRuntime.mockReturnValue(true)
    mocks.localStatus.mockResolvedValue({
      server: {
        state: 'running',
        loopbackUrl: 'http://127.0.0.1:9630',
        addresses: [{ url: 'http://192.168.1.10:9630', type: 'wifi' }],
      },
      daemon: { state: 'running', computerId: 3, serverUrl: 'http://192.168.1.10:9630' },
    })
    // 本地 daemon-config.json 还是旧库的令牌：computerId 对得上，但服务端从没收到过它的 enroll。
    mocks.getComputer.mockResolvedValue({ id: 3, lastSeenAt: null })
    localStorage.setItem('beecodeai.localComputerId:http://127.0.0.1:9630', '3')

    await ensureLocalComputerAccess('http://127.0.0.1:9630')

    expect(mocks.installConfig).toHaveBeenCalledWith({ id: 3 })
    expect(mocks.connectDaemon).toHaveBeenCalledWith('beecodeai_cfg', 'server')
  })

  it('配置本机接入器时不把手机切成接入模式', async () => {
    mocks.isTauri.mockReturnValue(false)
    mocks.hasLocalRuntime.mockReturnValue(true)
    mocks.localStatus.mockResolvedValue({
      server: {
        state: 'running',
        loopbackUrl: 'http://127.0.0.1:9630',
        addresses: [{ url: 'http://192.168.1.10:9630', type: 'wifi' }],
      },
      daemon: { state: 'unconfigured', computerId: null, serverUrl: null },
    })
    mocks.listComputers.mockResolvedValue([{ id: 7 }])
    mocks.installConfig.mockResolvedValue({
      installOptions: [
        {
          serverUrl: 'http://server.test:9630',
          daemonInstallConfig: 'beecodeai_cfg',
          installCommand: null,
        },
      ],
    })

    await ensureLocalComputerAccess('http://127.0.0.1:9630')

    // host=server：只写本机服务器自己的接入器配置，不能切接入模式。
    expect(mocks.connectDaemon).toHaveBeenCalledWith('beecodeai_cfg', 'server')
  })

  it('does not guess when several computers exist without a cache', async () => {
    mocks.listComputers.mockResolvedValue([{ id: 7 }, { id: 8 }])
    mocks.status.mockResolvedValue({
      configured: false,
      server_url: null,
      computer_id: null,
      output: '',
    })

    await ensureLocalComputerAccess('http://localhost:9630')

    expect(mocks.installConfig).not.toHaveBeenCalled()
    expect(mocks.saveConfig).not.toHaveBeenCalled()
  })
})
