import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SdkError } from '@/lib/sdk/errors'

// 当前登录用户 id=1，与 computer.ownerUserId 一致，使控制类入口可见
vi.mock('@/app/app-controller', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/app-controller')>()
  return {
    ...actual,
    useOptionalAppRuntime: () => ({ user: { id: 1, isSuperAdmin: false } }),
  }
})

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
  daemonInstalledBuildId: '20260816051456-6a335a4155d9' as string | null,
  daemonSyncStatus: null as 'ok' | 'installing' | 'failed' | null,
  daemonLatestBuildId: null as string | null,
}

const hostMode = vi.hoisted(() => ({ enabled: false }))

vi.mock('@/services/local-runtime', () => ({
  hasLocalRuntime: () => hostMode.enabled,
}))

const status = {
  ok: true as const,
  computerId: 1,
  online: true,
  instanceId: '11111111-1111-4111-8111-111111111111',
  buildId: '20260816051456-6a335a4155d9',
  installedBuildId: '20260816051456-6a335a4155d9' as string | null,
  latestBuildId: null as string | null,
  versions: [] as string[],
  upToDate: false,
  platform: 'linux',
  arch: 'x64',
  syncStatus: null as 'ok' | 'installing' | 'failed' | null,
  lastError: null as string | null,
  lastSyncAt: null as number | null,
}

const session = {
  sessionId: 101,
  taskId: 201,
  agentId: 301,
  runtimeType: 'claude',
  taskTitle: 'Resource task',
  agentName: 'Agent',
  isolation: 'cgroup' as const,
  cpu: { cores: 1, quotaCores: 2, throttleRatio: 0.25 },
  memory: { currentBytes: 1024, peakBytes: 2048, maxBytes: 4096, oomKilled: true },
  io: { readBps: 100, writeBps: 200 },
  pids: { current: 3, max: 10 },
  breaker: { state: 'closed' as const, dimension: null, since: null },
  activity: {
    status: 'turn-running' as const,
    runtimeOutputAgeMs: 1200,
    turnAgeMs: 3400,
    idleDeadlineMs: null,
  },
}

const resource = {
  isolation: 'cgroup' as const,
  fallbackReason: null,
  systemMemory: { totalBytes: 1000, availableBytes: 380, usedPercent: 62 },
  guard: {
    psi: { memory: 'ok' as const, io: 'ok' as const },
    limits: { cpuCores: 4, memoryHighBytes: 1024, memoryMaxBytes: 2048 },
  },
  disk: {
    status: 'ok' as const,
    path: '/',
    totalBytes: 1000,
    availableBytes: 600,
    usedBytes: 400,
    warningPercent: 80,
    blockPercent: 95,
    usedPercent: 40,
  },
  btrfs: {
    health: { status: 'not_btrfs' as const, path: '/' },
  },
  thermal: { sensors: [] },
  activeSessionCount: 1,
  sessions: [session],
  heavyWorkloads: [],
}

const api = {
  list: vi.fn(),
  get: vi.fn(),
  resource: vi.fn(),
  status: vi.fn(),
  runtimeInfo: vi.fn(),
  rename: vi.fn(),
  delete: vi.fn(),
  giteaStatus: vi.fn(),
  giteaConfigure: vi.fn(),
  giteaClear: vi.fn(),
}
const close = vi.fn()
const client = { computer: api, session: { close } }
let statusCallback: ((status: 'connected' | 'disconnected') => void) | null = null
vi.mock('@/services/agent-client', () => ({
  getClient: () => client,
  onStatus: (callback: typeof statusCallback) => {
    statusCallback = callback
    callback?.('connected')
    return () => {
      statusCallback = null
    }
  },
}))

import { ComputerDetail } from '@/pages/computers/detail'
import { ComputersList } from '@/pages/computers/list'
import { ComputerResourcesPage } from '@/pages/computers/resources'
import { useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useRepoStore } from '@/services/repo-store'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'
import { createInitialTaskConfig } from '@/services/task-state-machine'
import { useTaskStore } from '@/services/task-store'

function NavigateToSecondComputer() {
  const navigate = useNavigate()
  return (
    <button type="button" onClick={() => navigate('/computers/2')}>
      Second computer
    </button>
  )
}

/** 详情页在 /computers/:id，资源监控页在 /resources/:id */
function renderComputerPage(initialEntry: string) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/computers/:computerId" element={<ComputerDetail />} />
        <Route path="/resources/:computerId" element={<ComputerResourcesPage />} />
        <Route
          path="/home/tasks/:taskId/sessions/:sessionId"
          element={<div>Session destination</div>}
        />
      </Routes>
    </MemoryRouter>,
  )
}

/** 电脑列表在 /computers，卡片可跳详情、内层按钮可跳资源监控 */
function renderComputerList() {
  return render(
    <MemoryRouter initialEntries={['/computers']}>
      <Routes>
        <Route path="/computers" element={<ComputersList />} />
        <Route path="/computers/:computerId" element={<div>Detail destination</div>} />
        <Route path="/resources/:computerId" element={<div>Resources destination</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('Computer health pages', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    hostMode.enabled = false
    statusCallback = null
    useComputerStore.getState().reset()
    useRuntimeInfoStore.getState().reset()
    useAgentStore.setState({
      agents: [
        {
          id: 301,
          computerId: 1,
          name: 'Builder Agent',
          providerId: null,
          builtinModel: '',
          description: '',
          runtimeType: 'claude',
          order: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })
    useRepoStore.setState({
      repos: [
        {
          id: 401,
          name: 'BeeCodeAI',
          repoType: 'git',
          computerId: null,
          gitUrl: null,
          branch: 'main',
          description: '',
          subdirectory: null,
          localPath: null,
          allowInitScript: false,
          initSh: null,
          workdirCacheJson: null,
          initSource: 'database',
          workdirCacheSource: 'database',
          credentialIds: [],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })
    useTaskStore.setState({
      taskById: {
        201: {
          ...createInitialTaskConfig(),
          id: 201,
          repoId: 401,
          title: 'Resource task',
        },
      },
    })
    useComputerStore.setState({ computers: [computer] })
    api.get.mockResolvedValue(computer)
    api.resource.mockResolvedValue(resource)
    api.status.mockResolvedValue(status)
    api.runtimeInfo.mockResolvedValue({
      items: [
        {
          type: 'claude',
          supportsBuiltinModels: true,
          included: true,
          execution: 'externalProduct',
          registered: true,
          availability: 'available',
          installable: true,
          installing: false,
          version: '1.2.3',
        },
      ],
    })
    api.giteaStatus.mockResolvedValue({
      status: 'not-configured',
      tea: 'missing',
      gitIdentity: 'unset',
      messages: [],
    })
    close.mockResolvedValue({ closed: true })
  })

  it('shows status, version, key resources, and the resource action', async () => {
    render(
      <MemoryRouter>
        <ComputersList />
      </MemoryRouter>,
    )

    const card = await screen.findByRole('button', { name: '打开电脑 Workstation' })
    expect(card).toHaveTextContent('运行正常')
    expect(card).toHaveTextContent('版本 20260816051456-6a335a4155d9')
    expect(card).toHaveTextContent('已用 400 B / 共 1000 B')
    expect(card).toHaveTextContent('已用 620 B / 共 1000 B')
    expect(card).toHaveTextContent('1 个对话进行中')
    expect(screen.getByRole('button', { name: '资源监控 Workstation' })).toBeInTheDocument()
    expect(api.resource).toHaveBeenCalledWith({ id: 1 })
    expect(api.status).toHaveBeenCalledWith({ id: 1 })
  })

  it('marks the resource snapshot as last-known when the Server connection drops', async () => {
    render(
      <MemoryRouter>
        <ComputersList />
      </MemoryRouter>,
    )
    await screen.findByRole('button', { name: '打开电脑 Workstation' })

    act(() => statusCallback?.('disconnected'))

    expect(screen.getByText(/上次数据/)).toBeInTheDocument()
    expect(screen.getByText('版本 暂不可获取')).toBeInTheDocument()
  })

  it('opens the detail page when the whole card is clicked', async () => {
    renderComputerList()
    fireEvent.click(await screen.findByRole('button', { name: '打开电脑 Workstation' }))
    expect(await screen.findByText('Detail destination')).toBeInTheDocument()
  })

  it('opens the detail page with Enter on the card', async () => {
    renderComputerList()
    fireEvent.keyDown(await screen.findByRole('button', { name: '打开电脑 Workstation' }), {
      key: 'Enter',
    })
    expect(await screen.findByText('Detail destination')).toBeInTheDocument()
  })

  it('opens the detail page with Space on the card', async () => {
    renderComputerList()
    fireEvent.keyDown(await screen.findByRole('button', { name: '打开电脑 Workstation' }), {
      key: ' ',
    })
    expect(await screen.findByText('Detail destination')).toBeInTheDocument()
  })

  it('keeps Enter/Space on the resource button from opening the card detail', async () => {
    renderComputerList()
    const resourceButton = await screen.findByRole('button', { name: '资源监控 Workstation' })
    fireEvent.keyDown(resourceButton, { key: 'Enter' })
    fireEvent.keyDown(resourceButton, { key: ' ' })
    expect(screen.queryByText('Detail destination')).not.toBeInTheDocument()
    fireEvent.click(resourceButton)
    expect(await screen.findByText('Resources destination')).toBeInTheDocument()
  })

  it('hides the upgrade badge while the daemon is offline', async () => {
    useComputerStore.setState({ computers: [{ ...computer, reachability: 'offline' }] })
    api.status.mockResolvedValue({
      ...status,
      online: false,
      installedBuildId: 'old-build',
      latestBuildId: 'new-build',
    })
    renderComputerList()
    const card = await screen.findByRole('button', { name: '打开电脑 Workstation' })
    expect(card).toHaveTextContent('离线')
    expect(card).not.toHaveTextContent('可升级')
  })

  it('shows the upgrade badge when an online daemon has a newer build', async () => {
    api.status.mockResolvedValue({
      ...status,
      installedBuildId: 'old-build',
      latestBuildId: 'new-build',
    })
    renderComputerList()
    const card = await screen.findByRole('button', { name: '打开电脑 Workstation' })
    expect(card).toHaveTextContent('可升级')
  })

  it('does not render the resource action when no resource data is available', async () => {
    api.resource.mockRejectedValue(new SdkError('资源详情仅负责人可见', 403, 'PermissionDenied'))
    renderComputerList()
    const card = await screen.findByRole('button', { name: '打开电脑 Workstation' })
    expect(card).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '资源监控 Workstation' })).not.toBeInTheDocument()
  })

  it('renders the detail status chip from the shared tone palette', async () => {
    render(
      <MemoryRouter initialEntries={['/computers/1']}>
        <Routes>
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
        </Routes>
      </MemoryRouter>,
    )
    const chip = (await screen.findByText('在线', { exact: true })).closest('span')
    expect(chip).toHaveClass('bg-emerald-500/10')
    expect(chip).toHaveClass('text-emerald-700')
  })

  it('renders the offline detail chip in purple', async () => {
    api.get.mockResolvedValue({ ...computer, reachability: 'offline' })
    // 执行隧道不可达时 computer/status.online 也应为 false
    api.status.mockResolvedValue({ ...status, online: false })
    render(
      <MemoryRouter initialEntries={['/computers/1']}>
        <Routes>
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
        </Routes>
      </MemoryRouter>,
    )
    const chip = (await screen.findByText('离线', { exact: true })).closest('span')
    expect(chip).toHaveClass('bg-purple-500/10')
    expect(chip).toHaveClass('text-purple-700')
  })

  it('renders the complete Session resource row and navigates to the Session', async () => {
    renderComputerPage('/resources/1')

    expect(await screen.findByText('运行中 · 3 秒')).toBeInTheDocument()
    expect(screen.getByText('BeeCodeAI#201')).toBeInTheDocument()
    expect(screen.getByText('Builder Agent')).toBeInTheDocument()
    expect(screen.getByText('1.0/2.0 核')).toBeInTheDocument()
    expect(screen.getByText(/IO 读 100 B\/s/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '打开对话 Resource task' }))
    expect(await screen.findByText('Session destination')).toBeInTheDocument()
  })

  it('hides the disk path on Android and keeps it on desktop', async () => {
    api.status.mockResolvedValue({ ...status, platform: 'android' })
    const android = renderComputerPage('/resources/1')
    expect(await screen.findByText('运行中 · 3 秒')).toBeInTheDocument()
    expect(screen.queryByText('磁盘路径')).not.toBeInTheDocument()
    android.unmount()

    api.status.mockResolvedValue({ ...status, platform: 'linux' })
    renderComputerPage('/resources/1')
    expect(await screen.findByText('磁盘路径')).toBeInTheDocument()
  })

  it('hides the disk path in host mode even when status platform is null', async () => {
    hostMode.enabled = true
    api.status.mockResolvedValue({ ...status, platform: null })
    renderComputerPage('/resources/1')

    expect(await screen.findByText('运行中 · 3 秒')).toBeInTheDocument()
    expect(screen.queryByText('磁盘路径')).not.toBeInTheDocument()
    hostMode.enabled = false
  })

  it('shows the target Daemon buildId from computer/status', async () => {
    render(
      <MemoryRouter initialEntries={['/computers/1']}>
        <Routes>
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByText('20260816051456-6a335a4155d9')).toBeInTheDocument()
    expect(api.status).toHaveBeenCalledWith({ id: 1 })
  })

  it('does not keep showing a stale Daemon build after the Server disconnects', async () => {
    render(
      <MemoryRouter initialEntries={['/computers/1']}>
        <Routes>
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByText('20260816051456-6a335a4155d9')).toBeInTheDocument()
    act(() => statusCallback?.('disconnected'))
    // 版本行统一显示「暂不可获取」，不再残留 build id
    expect(screen.getAllByText('暂不可获取')).toHaveLength(1)
    expect(screen.queryByText('20260816051456-6a335a4155d9')).not.toBeInTheDocument()
  })

  it('shows only the second computer center error and drops the previous identity when its lookup fails', async () => {
    api.get.mockImplementation(async ({ id }: { id: number }) => {
      if (id === 2) throw new SdkError('电脑信息暂时不可用', 500, 'InternalError')
      return computer
    })

    render(
      <MemoryRouter initialEntries={['/computers/1']}>
        <NavigateToSecondComputer />
        <Routes>
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByText('20260816051456-6a335a4155d9')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Second computer'))
    // 第一台的 Daemon build 与管理内容立即消失，不得带着旧身份渲染
    expect(screen.queryByText('20260816051456-6a335a4155d9')).not.toBeInTheDocument()
    // 中心读取失败显示源头中文（带错误码），内部口径不上主界面
    expect(
      await screen.findByText('电脑信息暂时不可用（错误码：InternalError）'),
    ).toBeInTheDocument()
    expect(screen.queryByText(/中心信息|中心事实|Runtime/)).not.toBeInTheDocument()
    expect(screen.queryByText('Workstation')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '删除电脑' })).not.toBeInTheDocument()
    // 第二台中心读取失败，不触发其 Daemon status 查询
    expect(api.status).toHaveBeenCalledTimes(1)
  })

  it('ignores a stale Daemon build response after navigating to another Computer', async () => {
    const resolvers = new Map<number, (value: typeof status) => void>()
    api.get.mockImplementation(async ({ id }: { id: number }) => ({
      ...computer,
      id,
      name: id === 1 ? 'Workstation' : 'Second workstation',
    }))
    api.status.mockImplementation(
      ({ id }: { id: number }) =>
        new Promise((resolve) => {
          resolvers.set(id, resolve)
        }),
    )

    render(
      <MemoryRouter initialEntries={['/computers/1']}>
        <NavigateToSecondComputer />
        <Routes>
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
        </Routes>
      </MemoryRouter>,
    )

    await waitFor(() => expect(resolvers.has(1)).toBe(true))
    fireEvent.click(screen.getByText('Second computer'))
    await waitFor(() => expect(resolvers.has(2)).toBe(true))

    await act(async () => {
      resolvers.get(2)?.({ ...status, computerId: 2, buildId: '20260816051457-bbbbbbbbbbbb' })
    })
    expect(await screen.findByText('20260816051457-bbbbbbbbbbbb')).toBeInTheDocument()

    await act(async () => {
      resolvers.get(1)?.({ ...status, computerId: 1, buildId: '20260816051456-aaaaaaaaaaaa' })
    })
    expect(screen.getByText('20260816051457-bbbbbbbbbbbb')).toBeInTheDocument()
    expect(screen.queryByText('20260816051456-aaaaaaaaaaaa')).not.toBeInTheDocument()
  })

  it('marks the Daemon build unavailable instead of borrowing another module identity', async () => {
    api.status.mockRejectedValueOnce(new Error('offline'))
    render(
      <MemoryRouter initialEntries={['/computers/1']}>
        <Routes>
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findAllByText('暂不可获取')).toHaveLength(1)
  })

  it('closes a Session by sessionId and refreshes the current Computer', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    renderComputerPage('/resources/1')
    await screen.findByText('运行中 · 3 秒')
    fireEvent.click(screen.getByTitle('关闭对话并释放资源'))
    await waitFor(() => expect(close).toHaveBeenCalledWith({ sessionId: 101 }))
    await waitFor(() => expect(api.resource).toHaveBeenCalledTimes(2))
  })

  it('shows the resource error on a cold open instead of 暂无资源数据', async () => {
    // 回归（task 44326）：请求失败时 store 不保留 resource，错误文案不能只挂在 resource 块里。
    api.resource.mockRejectedValue(
      new SdkError(
        '电脑端返回的数据异常，请升级电脑端后重试；仍然失败请联系管理员',
        502,
        'InvalidDaemonResponse',
      ),
    )
    renderComputerPage('/resources/1')

    expect(
      await screen.findByText(
        '电脑端返回的数据异常，请升级电脑端后重试；仍然失败请联系管理员（错误码：InvalidDaemonResponse）',
      ),
    ).toBeInTheDocument()
    expect(screen.queryByText('暂无资源数据')).not.toBeInTheDocument()
  })

  it('keeps the last resource snapshot visible when manual refresh fails', async () => {
    renderComputerPage('/resources/1')
    await screen.findByText('运行中 · 3 秒')
    api.resource.mockRejectedValueOnce(new Error('资源不可用'))
    fireEvent.click(screen.getByRole('button', { name: '刷新实时资源' }))

    expect((await screen.findAllByText('资源不可用')).length).toBeGreaterThan(0)
    expect(screen.getByText('运行中 · 3 秒')).toBeInTheDocument()
    expect(screen.getByText(/更新于/)).toBeInTheDocument()
  })
})
