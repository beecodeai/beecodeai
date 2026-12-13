/**
 * 详情页升级入口 / 列表「可升级」标签集成测试。
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// 当前登录用户 id=1，与 computer.ownerUserId 一致，使控制类入口可见
vi.mock('@/app/app-controller', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/app-controller')>()
  return {
    ...actual,
    useOptionalAppRuntime: () => ({ user: { id: 1, isSuperAdmin: false } }),
  }
})

const OLD = '20260816051456-aaaaaaaaaaaa'
const NEW = '20260816051457-bbbbbbbbbbbb'

const computer = {
  id: 1,
  name: 'Workstation',
  reachability: 'online' as const,
  lastSeenAt: 2,
  deletedAt: null,
  createdAt: 1,
  updatedAt: 2,
  ownerUserId: 1,
  ownerDisplayName: 'Owner',
  daemonInstalledBuildId: OLD,
  daemonSyncStatus: null,
  daemonLatestBuildId: NEW,
}

const status = {
  ok: true as const,
  computerId: 1,
  online: true,
  instanceId: '11111111-1111-4111-8111-111111111111',
  buildId: OLD,
  installedBuildId: OLD,
  latestBuildId: NEW,
  versions: [NEW, OLD],
  upToDate: false,
  platform: 'linux',
  arch: 'x64',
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
  onStatus: (callback: (status: 'connected' | 'disconnected') => void) => {
    callback('connected')
    return () => undefined
  },
}))

import { ComputerDetail } from '@/pages/computers/detail'
import { ComputersList } from '@/pages/computers/list'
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

describe('daemon upgrade UI', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useComputerStore.getState().reset()
    useRuntimeInfoStore.getState().reset()
    useComputerStore.setState({ computers: [computer] })
    api.get.mockResolvedValue(computer)
    api.list.mockResolvedValue([computer])
    api.status.mockResolvedValue(status)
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
    api.runtimeInfo.mockResolvedValue({ items: [] })
    api.upgradeDaemon.mockResolvedValue({ accepted: true, buildId: NEW })
    api.installConfig.mockResolvedValue({
      computerId: 1,
      expiresAt: Date.now() + 86_400_000,
      buildId: '20260816051456-6a335a4155d9',
      installOptions: [
        {
          serverUrl: 'http://browser.test:9630',
          daemonInstallConfig: 'beecodeai_x',
          installCommand: { posix: 'posix-command', windows: 'windows-command' },
        },
      ],
    })
  })

  it('shows current/latest versions and opens the upgrade drawer', async () => {
    renderDetail()

    expect(await screen.findByText('版本')).toBeInTheDocument()
    expect(screen.getByText(OLD)).toBeInTheDocument()
    // 详情页不再显示「最新版本」，最新版本在升级抽屉内
    expect(screen.queryByText(NEW)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '升级接入器' }))
    expect(await screen.findByRole('button', { name: '升级' })).toBeInTheDocument()
    expect(screen.getByText(NEW)).toBeInTheDocument()
  })

  it('sends the selected target buildId to upgradeDaemon', async () => {
    renderDetail()

    fireEvent.click(await screen.findByRole('button', { name: '升级接入器' }))
    fireEvent.click(await screen.findByRole('button', { name: '升级' }))

    await waitFor(() => expect(api.upgradeDaemon).toHaveBeenCalledWith({ id: 1, buildId: NEW }))
  })

  it('does not offer an upgrade when already up to date', async () => {
    useComputerStore.setState({ computers: [{ ...computer, daemonInstalledBuildId: NEW }] })
    api.get.mockResolvedValue({ ...computer, daemonInstalledBuildId: NEW })
    api.status.mockResolvedValue({
      ...status,
      buildId: NEW,
      installedBuildId: NEW,
      latestBuildId: NEW,
      versions: [NEW],
      upToDate: true,
    })
    renderDetail()

    expect(await screen.findByText('版本')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '升级接入器' })).not.toBeInTheDocument()
  })

  it('does not offer an upgrade for a computer that was never installed', async () => {
    useComputerStore.setState({
      computers: [{ ...computer, reachability: 'unknown', lastSeenAt: null }],
    })
    api.get.mockResolvedValue({ ...computer, reachability: 'unknown', lastSeenAt: null })
    api.status.mockResolvedValue({
      ...status,
      online: false,
      buildId: undefined,
      installedBuildId: null,
    })
    renderDetail()

    expect(await screen.findByText('未安装')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '升级接入器' })).not.toBeInTheDocument()
  })

  it('shows the installing state from the server sync status', async () => {
    api.status.mockResolvedValue({ ...status, syncStatus: 'installing' })
    renderDetail()

    expect(await screen.findByText('升级中…')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '查看升级进度' })).toBeInTheDocument()
  })

  it('shows the failed state from the server sync status', async () => {
    api.status.mockResolvedValue({ ...status, syncStatus: 'failed', lastError: 'artifact missing' })
    renderDetail()

    expect(await screen.findByText('升级失败，请重试')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重试升级' })).toBeInTheDocument()
  })

  it('shows the App upgrade note for an Android host instead of the upgrade button', async () => {
    useComputerStore.setState({ computers: [{ ...computer, daemonInstalledBuildId: null }] })
    api.get.mockResolvedValue({ ...computer, daemonInstalledBuildId: null })
    api.status.mockResolvedValue({
      ...status,
      platform: 'android',
      buildId: OLD,
      installedBuildId: null,
      latestBuildId: NEW,
      upToDate: false,
    })
    renderDetail()

    expect(await screen.findByText('随 App 升级：')).toBeInTheDocument()
    expect(screen.getByText(/更新手机上的艺爪编程主机 App/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '升级接入器' })).not.toBeInTheDocument()
  })

  it('does not show the App upgrade note for an up-to-date or newer Android host', async () => {
    useComputerStore.setState({ computers: [{ ...computer, daemonInstalledBuildId: null }] })
    api.get.mockResolvedValue({ ...computer, daemonInstalledBuildId: null })
    api.status.mockResolvedValue({
      ...status,
      platform: 'android',
      buildId: NEW,
      installedBuildId: null,
      latestBuildId: OLD,
      upToDate: false,
    })
    const { unmount } = renderDetail()

    expect(await screen.findByText('版本')).toBeInTheDocument()
    expect(screen.queryByText('随 App 升级：')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '升级接入器' })).not.toBeInTheDocument()

    unmount()
    api.status.mockResolvedValue({
      ...status,
      platform: 'android',
      buildId: NEW,
      installedBuildId: null,
      latestBuildId: NEW,
      upToDate: true,
    })
    renderDetail()

    expect(await screen.findByText('版本')).toBeInTheDocument()
    expect(screen.queryByText('随 App 升级：')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '升级接入器' })).not.toBeInTheDocument()
  })

  it('does not show the App upgrade note when the Android host is offline', async () => {
    useComputerStore.setState({ computers: [{ ...computer, daemonInstalledBuildId: null }] })
    api.get.mockResolvedValue({ ...computer, daemonInstalledBuildId: null })
    api.status.mockResolvedValue({
      ...status,
      platform: 'android',
      online: false,
      buildId: undefined,
      installedBuildId: null,
      latestBuildId: NEW,
      upToDate: false,
    })
    renderDetail()

    expect(await screen.findByText('版本')).toBeInTheDocument()
    expect(screen.queryByText('随 App 升级：')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '升级接入器' })).not.toBeInTheDocument()
  })

  it('shows only the App upgrade note when an Android row has leftover desktop sync states', async () => {
    useComputerStore.setState({ computers: [{ ...computer, daemonInstalledBuildId: OLD }] })
    api.get.mockResolvedValue({ ...computer, daemonInstalledBuildId: OLD })
    api.status.mockResolvedValue({
      ...status,
      platform: 'android',
      buildId: OLD,
      installedBuildId: OLD,
      latestBuildId: NEW,
      syncStatus: 'failed',
      lastError: 'artifact missing',
    })
    const { unmount } = renderDetail()

    expect(await screen.findByText('版本')).toBeInTheDocument()
    expect(screen.getByText('随 App 升级：')).toBeInTheDocument()
    expect(screen.queryByText('升级失败，请重试')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重试升级' })).not.toBeInTheDocument()

    unmount()
    api.status.mockResolvedValue({
      ...status,
      platform: 'android',
      buildId: OLD,
      installedBuildId: OLD,
      latestBuildId: NEW,
      syncStatus: 'installing',
    })
    renderDetail()

    expect(await screen.findByText('版本')).toBeInTheDocument()
    expect(screen.getByText('随 App 升级：')).toBeInTheDocument()
    expect(screen.queryByText('升级中…')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '查看升级进度' })).not.toBeInTheDocument()
  })

  it('does not show the App upgrade note when the latest build is unknown', async () => {
    useComputerStore.setState({ computers: [{ ...computer, daemonInstalledBuildId: null }] })
    api.get.mockResolvedValue({ ...computer, daemonInstalledBuildId: null })
    api.status.mockResolvedValue({
      ...status,
      platform: 'android',
      buildId: OLD,
      installedBuildId: null,
      latestBuildId: null,
      versions: [],
    })
    renderDetail()

    expect(await screen.findByText('版本')).toBeInTheDocument()
    expect(screen.queryByText('随 App 升级：')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '升级接入器' })).not.toBeInTheDocument()
  })

  it('ignores a stale installed build for Android and keeps the upgrade entry away', async () => {
    useComputerStore.setState({ computers: [{ ...computer, daemonInstalledBuildId: OLD }] })
    api.get.mockResolvedValue({ ...computer, daemonInstalledBuildId: OLD })
    api.status.mockResolvedValue({
      ...status,
      platform: 'android',
      buildId: NEW,
      installedBuildId: OLD,
      latestBuildId: NEW,
      syncStatus: 'failed',
      lastError: 'artifact missing',
      upToDate: true,
    })
    renderDetail()

    expect(await screen.findByText('版本')).toBeInTheDocument()
    expect(screen.queryByText('随 App 升级：')).not.toBeInTheDocument()
    expect(screen.queryByText('升级失败，请重试')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '升级接入器' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重试升级' })).not.toBeInTheDocument()
  })

  it('does not show the 可升级 badge for an Android host with a stale installed build', async () => {
    useComputerStore.setState({ computers: [{ ...computer, daemonInstalledBuildId: OLD }] })
    api.list.mockResolvedValue([{ ...computer, daemonInstalledBuildId: OLD }])
    api.status.mockResolvedValue({
      ...status,
      platform: 'android',
      buildId: NEW,
      installedBuildId: OLD,
      latestBuildId: NEW,
      syncStatus: 'failed',
      upToDate: true,
    })
    render(
      <MemoryRouter>
        <ComputersList />
      </MemoryRouter>,
    )

    expect(await screen.findByText(`版本 ${NEW}`)).toBeInTheDocument()
    expect(screen.queryByText('可升级')).not.toBeInTheDocument()
  })

  it('adds the 可升级 badge on the computer list when a newer build exists', async () => {
    render(
      <MemoryRouter>
        <ComputersList />
      </MemoryRouter>,
    )

    expect(await screen.findByText('可升级')).toBeInTheDocument()
  })

  it('hides the 可升级 badge when the authoritative status is up to date, even if the cached list is stale', async () => {
    api.status.mockResolvedValue({
      ...status,
      buildId: NEW,
      installedBuildId: NEW,
      latestBuildId: NEW,
      versions: [NEW],
      upToDate: true,
    })
    render(
      <MemoryRouter>
        <ComputersList />
      </MemoryRouter>,
    )

    expect(await screen.findByText(`版本 ${NEW}`)).toBeInTheDocument()
    expect(screen.queryByText('可升级')).not.toBeInTheDocument()
  })
})
