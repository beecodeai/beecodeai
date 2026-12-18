import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Navigate, Route, Routes, useNavigate } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SdkError } from '@/lib/sdk/errors'

const computer = {
  id: 1,
  name: 'Workstation',
  reachability: 'online' as const,
  lastSeenAt: 2,
  daemonInstalledBuildId: '20260816051456-6a335a4155d9',
  deletedAt: null,
  createdAt: 1,
  updatedAt: 2,
  ownerUserId: 1,
  ownerDisplayName: 'Owner',
}
const resource = {
  isolation: 'cgroup' as const,
  fallbackReason: null,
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
  activeSessionCount: 0,
  sessions: [],
  heavyWorkloads: [],
}
const api = {
  get: vi.fn(),
  resource: vi.fn(),
  status: vi.fn(),
  runtimeInfo: vi.fn(),
  rename: vi.fn(),
  delete: vi.fn(),
}
const client = { computer: api, session: { close: vi.fn() } }
vi.mock('@/services/agent-client', () => ({
  getClient: () => client,
  onStatus: (callback: (status: 'connected') => void) => {
    callback('connected')
    return () => undefined
  },
}))
// 当前登录用户 id=1，与 computer.ownerUserId 一致，使控制类入口（owner/超管）可见
vi.mock('@/app/app-controller', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/app-controller')>()
  return {
    ...actual,
    useOptionalAppRuntime: () => ({ user: { id: 1, isSuperAdmin: false } }),
  }
})

import { ComputerDetail } from '@/pages/computers/detail'
import { ComputersList } from '@/pages/computers/list'
import { ComputerResourcesPage } from '@/pages/computers/resources'
import { useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useRepoStore } from '@/services/repo-store'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'
import { useTaskStore } from '@/services/task-store'

let navigateRef: ((to: string, options?: { replace?: boolean }) => void) | null = null

/** 测试内驱动路由切换的探针：暴露 useNavigate 给断言使用 */
function NavigateProbe() {
  const navigate = useNavigate()
  navigateRef = navigate
  return null
}

function renderAt(initialEntry: string) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <NavigateProbe />
      <Routes>
        <Route path="/computers" element={<div>Computers list destination</div>} />
        <Route path="/computers/:computerId" element={<ComputerDetail />} />
        <Route path="/resources" element={<Navigate to="/computers" replace />} />
        <Route path="/resources/:computerId" element={<ComputerResourcesPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

async function openComputerDeleteSheet() {
  fireEvent.click(screen.getByRole('button', { name: '删除电脑' }))
  const sheet = await screen.findByRole('dialog')
  const submit = within(sheet).getByRole('button', { name: '删除', exact: true })
  await waitFor(() => expect(submit).toBeEnabled())
  return { sheet, submit }
}

describe('Computer pages', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useAgentStore.setState({
      agents: [
        {
          id: 11,
          computerId: 1,
          name: 'Agent A',
          providerId: null,
          builtinModel: '',
          description: '',
          runtimeType: 'claude',
          order: null,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 12,
          computerId: 1,
          name: 'Agent B',
          providerId: null,
          builtinModel: '',
          description: '',
          runtimeType: 'codex',
          order: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      loading: false,
      error: null,
      fetchAgents: vi.fn().mockResolvedValue(undefined),
    })
    useRepoStore.setState({
      repos: [],
      loading: false,
      error: null,
      fetchRepos: vi.fn().mockResolvedValue(undefined),
    })
    useTaskStore.setState({
      taskById: {},
      openTaskIds: [],
      closedPageIds: [],
      refreshTaskLists: vi.fn().mockResolvedValue(undefined),
    })
    useComputerStore.getState().reset()
    useComputerStore.setState({ computers: [computer] })
    api.get.mockResolvedValue(computer)
    api.resource.mockResolvedValue(resource)
    api.status.mockResolvedValue({
      ok: true,
      computerId: computer.id,
      online: true,
      installedBuildId: '20260816051456-6a335a4155d9',
      latestBuildId: '20260816051456-6a335a4155d9',
      versions: ['20260816051456-6a335a4155d9'],
      upToDate: true,
      platform: 'linux',
      arch: 'x64',
      syncStatus: 'ok',
      lastError: null,
      lastSyncAt: null,
    })
    api.runtimeInfo.mockResolvedValue({ items: [] })
    api.delete.mockResolvedValue({ deleted: true })
  })

  it('opens the create page from the round plus action', async () => {
    render(
      <MemoryRouter initialEntries={['/computers']}>
        <Routes>
          <Route path="/computers" element={<ComputersList />} />
          <Route path="/computers/create" element={<div>Create destination</div>} />
        </Routes>
      </MemoryRouter>,
    )
    fireEvent.click(screen.getByRole('button', { name: '添加电脑' }))
    expect(await screen.findByText('Create destination')).toBeInTheDocument()
  })

  it('shows computer not found for a deleted Computer and does not request capabilities', async () => {
    // 软删=删除：Server 对已删电脑的 computer/get 返回 404，不再返回带 deletedAt 的实体。
    api.get.mockRejectedValue(new SdkError('电脑不存在', 404, 'ComputerNotFound'))
    useComputerStore.setState({ computers: [] })
    renderAt('/computers/1')
    expect(await screen.findByText('电脑不存在')).toBeInTheDocument()
    expect(api.resource).not.toHaveBeenCalled()
    expect(api.runtimeInfo).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: '重新安装' })).not.toBeInTheDocument()
  })

  it('shows management sections on the detail page and monitoring on the resources page', async () => {
    renderAt('/computers/1')
    expect(await screen.findByText('重新安装')).toBeInTheDocument()

    renderAt('/resources/1')
    expect(await screen.findByText('系统压力')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '刷新实时资源' })).toBeInTheDocument()
  })

  it('shows the Google Antigravity account row when daemon provides login state', async () => {
    useRuntimeInfoStore.getState().reset()
    api.runtimeInfo.mockResolvedValue({
      items: [
        {
          type: 'antigravity',
          supportsBuiltinModels: true,
          included: true,
          execution: 'externalProduct',
          deliveryLevel: 'required',
          registered: true,
          availability: 'available',
          installable: true,
          installing: false,
          login: { state: 'logged-in', accountName: 'google@example.com' },
        },
      ],
    })
    renderAt('/computers/1')

    const row = await screen.findByRole('button', { name: 'Google Antigravity 账号' })
    expect(row).toHaveTextContent('已登录 · google@example.com')
  })

  it('redirects the retired resources home to the unified Computers list', async () => {
    renderAt('/resources')
    expect(await screen.findByText('Computers list destination')).toBeInTheDocument()
  })

  it('keeps the detail page with an error when deletion fails, and returns to the list once the Server confirms it', async () => {
    api.delete.mockRejectedValueOnce(new SdkError('删除电脑失败，请稍后重试', 500, 'InternalError'))
    renderAt('/computers/1')
    await screen.findByText('重新安装')
    const { sheet, submit } = await openComputerDeleteSheet()
    expect(within(sheet).getByText('Agent A')).toBeInTheDocument()
    expect(within(sheet).getByText('Agent B')).toBeInTheDocument()
    fireEvent.click(submit)
    // 显示源头中文并附错误码，内部口径不上主界面
    expect(
      await screen.findByText('删除电脑失败，请稍后重试（错误码：InternalError）'),
    ).toBeInTheDocument()
    expect(screen.queryByText(/中心信息|中心事实|Runtime/)).not.toBeInTheDocument()
    // 失败必须留在详情页，不能跳走也不能出现已删除结论
    expect(screen.getByText('重新安装')).toBeInTheDocument()
    expect(screen.queryByText('Computers list destination')).not.toBeInTheDocument()

    api.delete.mockResolvedValueOnce({ deleted: true })
    fireEvent.click(submit)
    // Server 明确确认成功后 replace 回电脑列表
    await screen.findByText('Computers list destination')
    expect(screen.queryByRole('button', { name: '删除电脑' })).not.toBeInTheDocument()
  })

  it('returns to the list after an unknown deletion outcome is confirmed by re-reading the central fact', async () => {
    api.delete.mockRejectedValueOnce(new SdkError('outcome unknown', 0, 'OutcomeUnknown'))
    api.get.mockResolvedValueOnce(computer) // 首次加载：正常电脑
    api.get.mockRejectedValueOnce(new SdkError('电脑不存在', 404, 'ComputerNotFound')) // store 层未知结果回读
    api.get.mockRejectedValueOnce(new SdkError('电脑不存在', 404, 'ComputerNotFound')) // 数据层确认回读
    renderAt('/computers/1')
    await screen.findByText('重新安装')
    const { submit } = await openComputerDeleteSheet()
    fireEvent.click(submit)
    // 回读 404 确认已删除后走同一 committed 跳转
    await screen.findByText('Computers list destination')
  })

  it.each([
    {
      name: 'fails to re-read',
      thirdRead: () => Promise.reject(new Error('re-read failed')),
      expectedError: /操作结果未知/,
    },
    {
      name: 're-reads a computer that is not deleted',
      thirdRead: () => Promise.resolve({ ...computer }),
      expectedError: /操作结果未知/,
    },
  ])(
    'stays on the detail page without a committed toast when the unknown-outcome re-read $name',
    async ({ thirdRead, expectedError }) => {
      api.delete.mockRejectedValueOnce(new SdkError('outcome unknown', 0, 'OutcomeUnknown'))
      api.get.mockResolvedValueOnce(computer) // 首次加载：正常电脑
      api.get.mockResolvedValueOnce(computer) // store 层未知结果回读：未删除
      api.get.mockImplementationOnce(thirdRead) // 数据层确认回读：无事实证明
      renderAt('/computers/1')
      await screen.findByText('重新安装')
      const { submit } = await openComputerDeleteSheet()
      fireEvent.click(submit)
      // 回读拿不到"已删除"的中心事实证明时，必须留在详情页并保留可读错误
      expect(await screen.findByText(expectedError)).toBeInTheDocument()
      expect(screen.getByText('重新安装')).toBeInTheDocument()
      expect(screen.queryByText('Computers list destination')).not.toBeInTheDocument()
      expect(screen.queryByText('删除已提交')).not.toBeInTheDocument()
    },
  )

  it('does not keep the previous computer when the route switches to another id and the second read fails', async () => {
    api.get.mockImplementation(async ({ id }: { id: number }) => {
      if (id === 1) return computer
      throw new SdkError('电脑信息暂时不可用', 500, 'InternalError')
    })
    renderAt('/computers/1')
    await screen.findByText('重新安装')
    expect(screen.getByText('Workstation', { selector: 'h2' })).toBeInTheDocument()

    navigateRef?.('/computers/2')
    // 第二台读取失败：第一台的一切（名称/设置/安装/删除）必须立即消失，
    // 只显示第二台的源头中文（带错误码），内部口径不上主界面
    expect(
      await screen.findByText('电脑信息暂时不可用（错误码：InternalError）'),
    ).toBeInTheDocument()
    expect(screen.queryByText(/中心信息|中心事实|Runtime/)).not.toBeInTheDocument()
    expect(screen.queryByText('Workstation', { selector: 'h2' })).not.toBeInTheDocument()
    expect(screen.queryByText('重新安装')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '删除电脑' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重新安装' })).not.toBeInTheDocument()
  })

  it('renders only the second computer with its own id after the route switches successfully', async () => {
    const second = { ...computer, id: 2, name: 'Laptop' }
    let resolveSecond!: (value: typeof second) => void
    api.get.mockImplementation(({ id }: { id: number }) =>
      id === 1
        ? Promise.resolve(computer)
        : new Promise<typeof second>((resolve) => {
            resolveSecond = resolve
          }),
    )
    api.rename.mockResolvedValue(second)
    renderAt('/computers/1')
    await screen.findByText('重新安装')

    act(() => {
      navigateRef?.('/computers/2')
    })
    // 切换瞬间：旧电脑必须立即消失并进入加载态，不得等第二台读取完成
    expect(screen.queryByText('Workstation', { selector: 'h2' })).not.toBeInTheDocument()
    expect(screen.getByText('正在读取电脑信息…')).toBeInTheDocument()
    resolveSecond(second)
    expect(await screen.findByText('Laptop', { selector: 'h2' })).toBeInTheDocument()
    expect(screen.queryByText('Workstation', { selector: 'h2' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重命名' }))
    const dialog = await screen.findByRole('dialog')
    const nameInput = within(dialog).getByLabelText('显示名称')
    expect(nameInput).toHaveValue('Laptop')

    // 所有动作必须指向第二台：rename 收到 id=2
    fireEvent.change(nameInput, { target: { value: 'Laptop X' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await waitFor(() =>
      expect(api.rename).toHaveBeenCalledWith(expect.objectContaining({ id: 2, name: 'Laptop X' })),
    )
  })
})
