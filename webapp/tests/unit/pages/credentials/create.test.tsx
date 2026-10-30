/**
 * CredentialForm 测试
 *
 * 覆盖：详情页定义卡内保存（credential/update + 乐观锁）、自动授权独立即时开关、
 * 创建页归属默认不选中且未选归属时创建禁用、个人/团队创建参数、reveal 掩码语义。
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SdkError } from '@/lib/sdk/errors'
import { CredentialForm } from '../../../../src/pages/credentials/create'

const {
  getMock,
  revealMock,
  createMock,
  updateMock,
  deleteMock,
  usageMock,
  fetchTeamsMock,
  TEAMS,
  mocks,
} = vi.hoisted(() => {
  const state = {
    getMock: vi.fn(),
    revealMock: vi.fn(),
    createMock: vi.fn(),
    updateMock: vi.fn(),
    deleteMock: vi.fn(),
    usageMock: vi.fn(),
    fetchTeamsMock: vi.fn(),
    user: { id: 1, isSuperAdmin: false },
    TEAMS: [
      { id: 1, name: '团队一' },
      { id: 2, name: '团队二' },
    ],
  }
  return { ...state, mocks: state }
})

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    credential: {
      get: getMock,
      reveal: revealMock,
      create: createMock,
      update: updateMock,
      delete: deleteMock,
      usage: usageMock,
    },
  }),
}))

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

vi.mock('@/services/team-store', () => {
  const state = { teams: TEAMS, fetchTeams: fetchTeamsMock }
  const hook = (selector: (value: typeof state) => unknown) => selector(state)
  return {
    useTeamStore: Object.assign(hook, { getState: () => state }),
  }
})

vi.mock('@/app/app-controller', () => ({
  useOptionalAppRuntime: () => ({ user: mocks.user }),
}))

const detail = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  name: '凭证',
  description: '旧描述',
  instructions: '旧说明',
  envConfigured: true,
  scope: 'team' as const,
  teamId: 1,
  teamName: '团队一',
  ownerUserId: null,
  ownerName: null,
  taskId: null,
  taskTitle: null,
  autoMaterialize: false,
  taskCount: 0,
  frozen: false,
  files: [],
  createdAt: 0,
  updatedAt: 100,
  ...overrides,
})

function renderAt(path: string, routePath: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path={routePath} element={<CredentialForm />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('CredentialForm', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.user = { id: 1, isSuperAdmin: false }
    usageMock.mockResolvedValue({ items: [] })
  })

  it('编辑页无改动时保存禁用；改动后一次 update 提交内容', async () => {
    getMock.mockResolvedValue(detail())
    updateMock.mockResolvedValue(detail({ description: '改后' }))

    renderAt('/credentials/1/detail', '/credentials/:id/detail')
    await screen.findByDisplayValue('旧描述')

    const saveButton = screen.getByRole('button', { name: '保存' })
    expect(saveButton).toBeDisabled()

    fireEvent.change(screen.getByPlaceholderText('可选'), { target: { value: '改后' } })
    await waitFor(() => expect(saveButton).toBeEnabled())
    fireEvent.click(saveButton)

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1))
    const params = updateMock.mock.calls[0][0] as Record<string, unknown>
    expect(params.id).toBe(1)
    expect(params.description).toBe('改后')
    expect(params.expectedUpdatedAt).toBe(100)
    // 未改归属时不提交 teamId
    expect(params.teamId).toBeUndefined()
  })

  it('更换归属：选择团队后保存提交 teamId；不再请求使用记录', async () => {
    getMock.mockResolvedValue(detail())
    updateMock.mockResolvedValue(detail({ teamId: 2, teamName: '团队二' }))

    renderAt('/credentials/1/detail', '/credentials/:id/detail')
    await screen.findByDisplayValue('旧描述')
    expect(usageMock).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '更换归属' }))
    const targets = await screen.findAllByRole('button', { name: '团队二' })
    fireEvent.click(targets[targets.length - 1]!)
    expect(screen.getByText(/保存后生效/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1))
    expect((updateMock.mock.calls[0][0] as Record<string, unknown>).teamId).toBe(2)
  })

  it('自动授权是独立立即开关，不随定义卡保存提交', async () => {
    getMock.mockResolvedValue(detail())
    updateMock.mockResolvedValue(detail({ autoMaterialize: true }))

    renderAt('/credentials/1/detail', '/credentials/:id/detail')
    await screen.findByDisplayValue('旧描述')
    expect(screen.getByText('即时生效')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('switch', { name: '自动授权' }))
    await waitFor(() => expect(updateMock).toHaveBeenCalledWith({ id: 1, autoMaterialize: true }))
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
  })

  it('创建页默认不选中归属，未选归属时创建禁用并提示', async () => {
    renderAt('/credentials/create', '/credentials/create')
    expect(screen.getByText('请选择归属')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '创建' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '团队' })).toBeEnabled()
  })

  it('创建个人凭证：scope=personal，不传 teamId/taskId', async () => {
    createMock.mockResolvedValue(detail({ id: 10, name: '个人', scope: 'personal' }))

    renderAt('/credentials/create', '/credentials/create')
    fireEvent.click(screen.getByRole('button', { name: '仅自己' }))
    expect(screen.queryByText(/团队成员均可见/)).toBeNull()
    fireEvent.change(screen.getByPlaceholderText('例如 阿里云 OSS'), {
      target: { value: '个人' },
    })
    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    await waitFor(() => expect(createMock).toHaveBeenCalled())
    const params = createMock.mock.calls[0][0] as Record<string, unknown>
    expect(params.scope).toBe('personal')
    expect(params.teamId).toBeUndefined()
    expect(params.taskId).toBeUndefined()
    expect(params.name).toBe('个人')
  })

  it('创建团队凭证：必须选团队，提交 scope=team + teamId', async () => {
    createMock.mockResolvedValue(detail({ id: 11, name: '团队凭证', scope: 'team' }))

    renderAt('/credentials/create', '/credentials/create')
    fireEvent.click(screen.getByRole('button', { name: '团队' }))
    expect(screen.getByText('团队成员均可见；高敏令牌建议放个人凭证')).toBeInTheDocument()
    fireEvent.change(screen.getByPlaceholderText('例如 阿里云 OSS'), {
      target: { value: '团队凭证' },
    })
    expect(screen.getByRole('button', { name: '创建' })).toBeDisabled()

    fireEvent.click(screen.getByText('请选择团队'))
    const dialog = await screen.findByRole('dialog', { name: '选择团队' })
    fireEvent.click(within(dialog).getByText('团队二').closest('button') as HTMLButtonElement)
    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    await waitFor(() => expect(createMock).toHaveBeenCalled())
    const params = createMock.mock.calls[0][0] as Record<string, unknown>
    expect(params.scope).toBe('team')
    expect(params.teamId).toBe(2)
  })

  it('REVEAL-01：默认掩码，未查看保存时省略 envText 与 files', async () => {
    getMock.mockResolvedValue(detail())
    updateMock.mockResolvedValue(detail({ description: '改后' }))

    renderAt('/credentials/1/detail', '/credentials/:id/detail')
    await screen.findByDisplayValue('旧描述')

    expect(screen.getByRole('button', { name: '查看' })).toBeInTheDocument()
    expect(screen.queryByDisplayValue('K=V')).not.toBeInTheDocument()
    expect(revealMock).not.toHaveBeenCalled()

    fireEvent.change(screen.getByPlaceholderText('可选'), { target: { value: '改后' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1))
    const params = updateMock.mock.calls[0][0] as Record<string, unknown>
    expect(params).not.toHaveProperty('envText')
    expect(params).not.toHaveProperty('files')
  })

  it('REVEAL-01：查看后清空 envText 提交 null', async () => {
    getMock.mockResolvedValue(detail())
    revealMock.mockResolvedValue({ id: 1, envText: 'K=V', files: [], updatedAt: 100 })
    updateMock.mockResolvedValue(detail())

    renderAt('/credentials/1/detail', '/credentials/:id/detail')
    await screen.findByDisplayValue('旧描述')
    fireEvent.click(screen.getByRole('button', { name: '查看' }))

    const textarea = await screen.findByDisplayValue('K=V')
    expect(revealMock).toHaveBeenCalledWith({ id: 1 })
    fireEvent.change(textarea, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1))
    expect((updateMock.mock.calls[0][0] as Record<string, unknown>).envText).toBeNull()
  })

  it('REVEAL-01：envConfigured=false 时直接编辑 envText 并提交', async () => {
    getMock.mockResolvedValue(detail({ envConfigured: false }))
    updateMock.mockResolvedValue(detail({ envConfigured: true }))

    renderAt('/credentials/1/detail', '/credentials/:id/detail')
    await screen.findByDisplayValue('旧描述')

    expect(screen.queryByRole('button', { name: '查看' })).not.toBeInTheDocument()
    const textarea = screen.getByPlaceholderText(/MYSQL_HOST/)
    fireEvent.change(textarea, { target: { value: 'A=B' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1))
    expect((updateMock.mock.calls[0][0] as Record<string, unknown>).envText).toBe('A=B')
  })

  it('任务凭证：字段只读、无保存/自动开关，但有删除', async () => {
    getMock.mockResolvedValue(
      detail({
        scope: 'task',
        teamId: null,
        teamName: null,
        taskId: 5,
        taskTitle: '任务五',
      }),
    )
    renderAt('/credentials/1/detail', '/credentials/:id/detail')
    await screen.findByDisplayValue('旧描述')

    expect(screen.queryByRole('button', { name: '保存' })).toBeNull()
    expect(screen.queryByRole('switch', { name: '自动授权' })).toBeNull()
    expect(screen.getByRole('button', { name: '删除凭证' })).toBeInTheDocument()
    expect(screen.getByText('你没有管理该凭证的权限')).toBeInTheDocument()
  })

  it('冻结凭证：超管只读、不放开编辑，但可删除', async () => {
    mocks.user = { id: 1, isSuperAdmin: true }
    getMock.mockResolvedValue(
      detail({
        scope: 'personal',
        teamId: null,
        teamName: null,
        ownerUserId: 9,
        ownerName: '停用用户',
        frozen: true,
      }),
    )
    renderAt('/credentials/1/detail', '/credentials/:id/detail')
    await screen.findByDisplayValue('旧描述')

    expect(screen.getByText(/该凭证已冻结/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull()
    expect(screen.getByRole('button', { name: '删除凭证' })).toBeInTheDocument()
  })

  it('团队凭证详情提示团队成员均可见；个人凭证不提示', async () => {
    getMock.mockResolvedValue(detail())
    const teamView = renderAt('/credentials/1/detail', '/credentials/:id/detail')
    await screen.findByDisplayValue('旧描述')
    expect(screen.getByText('团队成员均可见；高敏令牌建议放个人凭证')).toBeInTheDocument()
    teamView.unmount()

    getMock.mockResolvedValue(
      detail({ scope: 'personal', teamId: null, teamName: null, ownerUserId: 1, ownerName: '我' }),
    )
    renderAt('/credentials/1/detail', '/credentials/:id/detail')
    await screen.findByDisplayValue('旧描述')
    expect(screen.queryByText(/团队成员均可见/)).toBeNull()
  })

  it('个人凭证改归属到团队时提前提示团队成员均可见', async () => {
    getMock.mockResolvedValue(
      detail({ scope: 'personal', teamId: null, teamName: null, ownerUserId: 1, ownerName: '我' }),
    )

    renderAt('/credentials/1/detail', '/credentials/:id/detail')
    await screen.findByDisplayValue('旧描述')
    expect(screen.queryByText(/团队成员均可见/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '更换归属' }))
    const targets = await screen.findAllByRole('button', { name: '团队一' })
    fireEvent.click(targets[targets.length - 1]!)
    expect(screen.getByText('团队成员均可见；高敏令牌建议放个人凭证')).toBeInTheDocument()
  })

  it('已删除凭证：服务端 404，详情按不存在处理', async () => {
    mocks.user = { id: 1, isSuperAdmin: true }
    getMock.mockRejectedValue(new SdkError('凭证不存在', 404, 'ObjectNotFound'))

    renderAt('/credentials/1/detail', '/credentials/:id/detail')
    await screen.findByText('该凭证不存在或已被删除')
    expect(screen.queryByRole('button', { name: '彻底删除' })).toBeNull()
    expect(screen.queryByRole('button', { name: '删除凭证' })).toBeNull()
  })
})
