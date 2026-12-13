/**
 * 电脑详情页只读门禁
 *
 * 未安装态会常驻展开安装面板，面板挂载即调用 computer/installConfig（签发/续期注册码）。
 * 只读账号不能走这条写路径，所以不渲染安装区；已安装态的「重新安装」点击后才请求，保持原样。
 *
 * 只 mock 登录用户与 client，渲染真实 ComputerDetail，直接断言 installConfig 调用次数——
 * 这样才卡得住「页面加载自动请求」这个回归点。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ isReadOnly: false }))

vi.mock('@/app/app-controller', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/app-controller')>()
  return {
    ...actual,
    useOptionalAppRuntime: () => ({
      user: { id: 1, isSuperAdmin: false, isReadOnly: state.isReadOnly },
    }),
  }
})

const BUILD = '20260816051456-aaaaaaaaaaaa'

const computer = {
  id: 1,
  name: 'Workstation',
  reachability: 'unknown' as const,
  lastSeenAt: null,
  deletedAt: null,
  createdAt: 1,
  updatedAt: 2,
  ownerUserId: 1,
  ownerDisplayName: 'Owner',
  daemonInstalledBuildId: null as string | null,
  daemonSyncStatus: null,
  daemonLatestBuildId: null as string | null,
}

const status = {
  ok: true as const,
  computerId: 1,
  online: false,
  instanceId: '11111111-1111-4111-8111-111111111111',
  buildId: null as string | null,
  installedBuildId: null as string | null,
  latestBuildId: null as string | null,
  versions: [] as string[],
  upToDate: true,
  platform: null as string | null,
  arch: null as string | null,
  syncStatus: null,
  lastError: null,
  lastSyncAt: null,
}

const api = {
  list: vi.fn(),
  get: vi.fn(),
  resource: vi.fn(),
  status: vi.fn(),
  runtimeInfo: vi.fn(),
  upgradeDaemon: vi.fn(),
  installConfig: vi.fn(),
  rename: vi.fn(),
  delete: vi.fn(),
}

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ computer: api, session: { close: vi.fn() } }),
  getServerUrl: () => 'http://browser.test:9630',
  onStatus: (callback: (status: 'connected') => void) => {
    callback('connected')
    return () => undefined
  },
}))

import { ComputerDetail } from '@/pages/computers/detail'
import { useComputerStore } from '@/services/computer-store'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'

function renderDetail() {
  return render(
    <MemoryRouter initialEntries={['/computers/1']}>
      <Routes>
        <Route path="/computers/:computerId" element={<ComputerDetail />} />
      </Routes>
    </MemoryRouter>,
  )
}

function seed(target: typeof computer) {
  useComputerStore.setState({ computers: [target] })
  api.get.mockResolvedValue(target)
  api.list.mockResolvedValue([target])
  api.status.mockResolvedValue({
    ...status,
    buildId: target.daemonInstalledBuildId,
    installedBuildId: target.daemonInstalledBuildId,
    latestBuildId: target.daemonInstalledBuildId,
  })
  api.runtimeInfo.mockResolvedValue({ items: [] })
}

describe('电脑详情页安装区与只读账号', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state.isReadOnly = false
    useComputerStore.getState().reset()
    useRuntimeInfoStore.getState().reset()
    api.resource.mockResolvedValue({
      isolation: 'cgroup',
      fallbackReason: null,
      guard: {
        psi: { memory: 'ok', io: 'ok' },
        limits: { cpuCores: 4, memoryHighBytes: 1024, memoryMaxBytes: 2048 },
      },
      disk: {
        status: 'ok',
        path: '/',
        totalBytes: 1000,
        availableBytes: 600,
        usedBytes: 400,
        warningPercent: 80,
        blockPercent: 95,
        usedPercent: 40,
      },
      btrfs: { health: { status: 'not_btrfs', path: '/' } },
      thermal: { sensors: [] },
      activeSessionCount: 0,
      sessions: [],
      heavyWorkloads: [],
    })
    api.installConfig.mockResolvedValue({
      computerId: 1,
      expiresAt: Date.now() + 86_400_000,
      buildId: BUILD,
      installOptions: [
        {
          serverUrl: 'http://browser.test:9630',
          daemonInstallConfig: 'beecodeai_x',
          installCommand: { posix: 'posix-command', windows: 'windows-command' },
        },
      ],
    })
  })

  it('只读账号 + 未安装：不渲染安装区，也不请求 installConfig', async () => {
    state.isReadOnly = true
    seed({ ...computer })
    renderDetail()

    expect(await screen.findByText('未安装')).toBeInTheDocument()
    expect(screen.queryByText('在电脑上安装')).toBeNull()
    // 页面加载不能自动发起写请求：这是本次修复的安全性质。
    expect(api.installConfig).not.toHaveBeenCalled()
  })

  it('只读账号 + 已安装：保留重新安装入口，点击前不请求', async () => {
    state.isReadOnly = true
    seed({ ...computer, reachability: 'offline', lastSeenAt: 2, daemonInstalledBuildId: BUILD })
    renderDetail()

    const button = await screen.findByRole('button', { name: /重新安装/ })
    expect(api.installConfig).not.toHaveBeenCalled()

    fireEvent.click(button)
    await waitFor(() => expect(api.installConfig).toHaveBeenCalledWith({ id: 1 }))
  })

  it('普通账号 + 未安装：安装入口出现且自动请求 installConfig', async () => {
    seed({ ...computer })
    renderDetail()

    expect(await screen.findByText('在电脑上安装')).toBeInTheDocument()
    await waitFor(() => expect(api.installConfig).toHaveBeenCalledWith({ id: 1 }))
    // 普通账号仍能渲染安装命令（本次只加只读门禁，不改安装面板）
    expect(await screen.findByText('posix-command')).toBeInTheDocument()
  })
})
