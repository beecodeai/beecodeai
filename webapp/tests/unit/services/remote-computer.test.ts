import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SdkError } from '@/lib/sdk'
import type { HumanUser } from '@/lib/sdk/modules/auth'

const mocks = vi.hoisted(() => ({
  client: null as null | { computer: Record<string, ReturnType<typeof vi.fn>> },
  status: vi.fn(),
  deviceName: vi.fn(),
  saveConfig: vi.fn(),
  startDaemon: vi.fn(),
}))

vi.mock('@/services/agent-client', () => ({ getClient: () => mocks.client }))
vi.mock('@/services/control-plane', () => ({
  controlPlane: {
    status: mocks.status,
    deviceName: mocks.deviceName,
    saveConfig: mocks.saveConfig,
    startDaemon: mocks.startDaemon,
  },
}))

import {
  computerNameFromHost,
  connectRemoteComputer,
  RemoteConnectError,
  readConfiguredComputer,
} from '@/services/remote-computer'

const user: HumanUser = {
  id: 1,
  account: 'boss',
  displayName: 'boss',
  status: 'active',
  isSuperAdmin: false,
  isReadOnly: false,
  createdAt: 0,
  updatedAt: 0,
}

const localStatus = {
  configured: false,
  server_url: null,
  computer_id: null,
  output: JSON.stringify({ health: false, taskState: 'Ready' }),
  register_state: null,
  startup_error: null,
  elevated: null,
  daemon_build_id: null,
}

const healthyStatus = {
  ...localStatus,
  configured: true,
  server_url: 'http://192.168.1.20:9630',
  computer_id: 12,
  output: JSON.stringify({ health: true, taskState: 'Running' }),
  register_state: 'registered',
}

const unhealthyStatus = {
  ...healthyStatus,
  output: JSON.stringify({ health: false, taskState: 'Ready' }),
  register_state: null,
}

const computerRow = {
  id: 12,
  name: '本机 · DESKTOP-8F3K2L',
  reachability: 'offline',
  lastSeenAt: null,
  ownerUserId: 1,
  ownerDisplayName: 'boss',
  deletedAt: null,
  createdAt: 0,
  updatedAt: 0,
  daemonInstalledBuildId: null,
  daemonSyncStatus: null,
  daemonLatestBuildId: null,
}

function sdkError(code: string, message = code, status = 409) {
  return new SdkError(message, status, code)
}

beforeEach(() => {
  vi.clearAllMocks()
  const computer = {
    create: vi.fn(),
    installConfig: vi.fn(),
    list: vi.fn(),
    get: vi.fn(),
  }
  mocks.client = { computer }
  mocks.status.mockResolvedValue(localStatus)
  mocks.deviceName.mockResolvedValue('DESKTOP-8F3K2L')
  mocks.saveConfig.mockResolvedValue('ok')
  mocks.startDaemon.mockResolvedValue('ok')
})

describe('computerNameFromHost', () => {
  it('keeps 本机 and prefixes other hostnames', () => {
    expect(computerNameFromHost('DESKTOP-8F3K2L')).toBe('本机 · DESKTOP-8F3K2L')
    expect(computerNameFromHost('MacBook-Pro')).toBe('本机 · MacBook-Pro')
    expect(computerNameFromHost('')).toBe('本机')
    expect(computerNameFromHost('  ')).toBe('本机')
    expect(computerNameFromHost('本机')).toBe('本机')
  })
})

describe('connectRemoteComputer', () => {
  it('creates 本机 · hostname, installs the config and saves it', async () => {
    const computer = mocks.client!.computer
    computer.create.mockResolvedValue({ computerId: 12 })
    computer.installConfig.mockResolvedValue({
      installOptions: [
        {
          serverUrl: 'http://server.test:9630',
          daemonInstallConfig: 'beecodeai_code',
          installCommand: null,
        },
      ],
    })
    mocks.status.mockResolvedValueOnce(localStatus).mockResolvedValueOnce(healthyStatus)

    await expect(
      connectRemoteComputer({ serverUrl: 'http://192.168.1.20:9630', user }),
    ).resolves.toEqual({
      computerId: 12,
    })

    expect(computer.create).toHaveBeenCalledWith({ name: '本机 · DESKTOP-8F3K2L' })
    expect(computer.installConfig).toHaveBeenCalledWith({ id: 12 })
    expect(mocks.saveConfig).toHaveBeenCalledWith('beecodeai_code')
    expect(mocks.startDaemon).not.toHaveBeenCalled()
  })

  it('reports an already configured daemon with a stable kind', async () => {
    mocks.status.mockResolvedValue(healthyStatus)

    const error = await connectRemoteComputer({
      serverUrl: 'http://192.168.1.20:9630',
      user,
    }).catch((cause) => cause)

    expect(error).toMatchObject({
      kind: 'already-configured',
      summary: '这台电脑已经接入服务器。',
    })
    expect(mocks.client!.computer.create).not.toHaveBeenCalled()
  })

  it('uses 本机 when the hostname is empty', async () => {
    const computer = mocks.client!.computer
    mocks.deviceName.mockResolvedValue('')
    computer.create.mockResolvedValue({ computerId: 12 })
    computer.installConfig.mockResolvedValue({
      installOptions: [
        { serverUrl: 'http://server.test:9630', daemonInstallConfig: 'code', installCommand: null },
      ],
    })
    mocks.status.mockResolvedValueOnce(localStatus).mockResolvedValueOnce(healthyStatus)

    await connectRemoteComputer({ serverUrl: 'http://192.168.1.20:9630', user })

    expect(computer.create).toHaveBeenCalledWith({ name: '本机' })
  })

  it('reports another active computer with the same name as conflict-mine', async () => {
    const computer = mocks.client!.computer
    computer.create.mockRejectedValue(sdkError('ObjectAlreadyExists', '对象已存在'))
    computer.list.mockResolvedValue([computerRow])

    const error = await connectRemoteComputer({
      serverUrl: 'http://192.168.1.20:9630',
      user,
    }).catch((cause) => cause)

    expect(error).toBeInstanceOf(RemoteConnectError)
    expect(error).toMatchObject({
      kind: 'conflict-mine',
      conflictName: '本机 · DESKTOP-8F3K2L',
    })
  })

  it('reports another account computer as conflict-other', async () => {
    const computer = mocks.client!.computer
    computer.create.mockRejectedValue(sdkError('ObjectAlreadyExists', '对象已存在'))
    computer.list.mockResolvedValue([
      { ...computerRow, ownerUserId: 2, ownerDisplayName: 'CEO百万' },
    ])

    const error = await connectRemoteComputer({
      serverUrl: 'http://192.168.1.20:9630',
      user,
    }).catch((cause) => cause)

    expect(error).toMatchObject({
      kind: 'conflict-other',
      conflictOwner: 'CEO百万',
    })
  })

  it('reuses the computer found after a create timeout', async () => {
    const computer = mocks.client!.computer
    computer.create.mockRejectedValue(sdkError('Timeout', 'timeout', 504))
    computer.list.mockResolvedValue([computerRow])
    computer.installConfig.mockResolvedValue({
      installOptions: [
        { serverUrl: 'http://server.test:9630', daemonInstallConfig: 'code', installCommand: null },
      ],
    })
    mocks.status.mockResolvedValueOnce(localStatus).mockResolvedValueOnce(healthyStatus)

    await expect(
      connectRemoteComputer({ serverUrl: 'http://192.168.1.20:9630', user }),
    ).resolves.toEqual({
      computerId: 12,
    })
    expect(computer.create).toHaveBeenCalledOnce()
    expect(computer.installConfig).toHaveBeenCalledWith({ id: 12 })
  })

  it('does not invent a computer when a create timeout has no record', async () => {
    const computer = mocks.client!.computer
    computer.create.mockRejectedValue(sdkError('Timeout', 'timeout', 504))
    computer.list.mockResolvedValue([])

    const error = await connectRemoteComputer({
      serverUrl: 'http://192.168.1.20:9630',
      user,
    }).catch((cause) => cause)

    expect(error).toMatchObject({
      kind: 'create',
      summary: '没有确认电脑是否创建，请重试。',
    })
  })

  it('keeps the created id when installConfig fails', async () => {
    const computer = mocks.client!.computer
    computer.create.mockResolvedValue({ computerId: 12 })
    computer.installConfig.mockRejectedValue(sdkError('PermissionDenied', '没有权限', 403))
    mocks.status.mockResolvedValueOnce(localStatus)

    const error = await connectRemoteComputer({
      serverUrl: 'http://192.168.1.20:9630',
      user,
    }).catch((cause) => cause)

    expect(error).toMatchObject({
      kind: 'install',
      summary: '电脑已创建，但没有拿到配置。',
      computerId: 12,
    })
  })

  it('does not claim the config was written when saveConfig fails', async () => {
    const computer = mocks.client!.computer
    computer.create.mockResolvedValue({ computerId: 12 })
    computer.installConfig.mockResolvedValue({
      installOptions: [
        { serverUrl: 'http://server.test:9630', daemonInstallConfig: 'code', installCommand: null },
      ],
    })
    mocks.saveConfig.mockRejectedValue(new Error('connection refused'))
    mocks.status.mockResolvedValueOnce(localStatus)

    const error = await connectRemoteComputer({
      serverUrl: 'http://192.168.1.20:9630',
      user,
    }).catch((cause) => cause)

    expect(error).toMatchObject({
      kind: 'write',
      summary: '接入没有完成。',
      computerId: 12,
    })
  })

  it('reports start failure after the config was written', async () => {
    const computer = mocks.client!.computer
    computer.create.mockResolvedValue({ computerId: 12 })
    computer.installConfig.mockResolvedValue({
      installOptions: [
        { serverUrl: 'http://server.test:9630', daemonInstallConfig: 'code', installCommand: null },
      ],
    })
    mocks.status.mockResolvedValueOnce(localStatus).mockResolvedValueOnce(unhealthyStatus)
    mocks.startDaemon.mockRejectedValue(new Error('start failed'))

    const error = await connectRemoteComputer({
      serverUrl: 'http://192.168.1.20:9630',
      user,
    }).catch((cause) => cause)

    expect(error).toMatchObject({
      kind: 'start',
      summary: '配置已写入，但接入器没有启动。',
      computerId: 12,
    })
  })

  it('reuses the provided id on retry instead of creating a new computer', async () => {
    const computer = mocks.client!.computer
    computer.installConfig.mockResolvedValue({
      installOptions: [
        { serverUrl: 'http://server.test:9630', daemonInstallConfig: 'code', installCommand: null },
      ],
    })
    mocks.status.mockResolvedValueOnce(localStatus).mockResolvedValueOnce(healthyStatus)

    await connectRemoteComputer({
      serverUrl: 'http://192.168.1.20:9630',
      user,
      computerId: 12,
    })

    expect(computer.create).not.toHaveBeenCalled()
    expect(computer.installConfig).toHaveBeenCalledWith({ id: 12 })
  })

  it('reports a deleted retry computer as removed instead of silently recreating', async () => {
    const computer = mocks.client!.computer
    computer.installConfig.mockRejectedValue(sdkError('ComputerNotFound', '电脑不存在', 404))
    mocks.status.mockResolvedValueOnce(localStatus)

    const error = await connectRemoteComputer({
      serverUrl: 'http://192.168.1.20:9630',
      user,
      computerId: 12,
    }).catch((cause) => cause)

    expect(error).toMatchObject({
      kind: 'removed',
      summary: '这台电脑已被移除。',
    })
    expect(computer.create).not.toHaveBeenCalled()
  })
})

describe('readConfiguredComputer', () => {
  const current = 'http://192.168.1.20:9630'

  it('returns mine for the owner', async () => {
    mocks.client!.computer.get.mockResolvedValue(computerRow)
    await expect(
      readConfiguredComputer({
        status: healthyStatus,
        serverUrl: current,
        user,
      }),
    ).resolves.toEqual({ kind: 'mine' })
  })

  it('returns other with name, id and owner', async () => {
    mocks.client!.computer.get.mockResolvedValue({
      ...computerRow,
      ownerUserId: 2,
      ownerDisplayName: 'CEO百万',
    })
    await expect(
      readConfiguredComputer({
        status: healthyStatus,
        serverUrl: current,
        user,
      }),
    ).resolves.toEqual({
      kind: 'other',
      name: '本机 · DESKTOP-8F3K2L',
      id: 12,
      owner: 'CEO百万',
    })
  })

  it('returns removed when get returns 404', async () => {
    mocks.client!.computer.get.mockRejectedValue(sdkError('ComputerNotFound', '电脑不存在', 404))
    await expect(
      readConfiguredComputer({
        status: healthyStatus,
        serverUrl: current,
        user,
      }),
    ).resolves.toEqual({ kind: 'removed' })
  })

  it('does not call get when the daemon points at another server', async () => {
    await expect(
      readConfiguredComputer({
        status: healthyStatus,
        serverUrl: 'http://10.0.0.5:9630',
        user,
      }),
    ).resolves.toEqual({
      kind: 'other-server',
      serverUrl: current,
    })
    expect(mocks.client!.computer.get).not.toHaveBeenCalled()
  })
})
