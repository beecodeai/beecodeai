import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RepoPushMirror, RepoPushMirrorView } from '@/lib/schemas/repos-api'
import { RepoSyncPanel } from '@/pages/repos/repo-sync-panel'

const { getMock, addMock, deleteMock, syncMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  addMock: vi.fn(),
  deleteMock: vi.fn(),
  syncMock: vi.fn(),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    repo: {
      pushMirrorGet: getMock,
      pushMirrorAdd: addMock,
      pushMirrorDelete: deleteMock,
      pushMirrorSync: syncMock,
    },
  }),
}))

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))

function mirror(overrides: Partial<RepoPushMirror> = {}): RepoPushMirror {
  return {
    remoteName: 'remote-1',
    url: 'https://github.com/acme/app.git',
    intervalSeconds: 7200,
    syncOnCommit: true,
    status: 'ok',
    lastAttemptAt: Date.now(),
    error: null,
    ...overrides,
  }
}

function view(overrides: Partial<RepoPushMirrorView> = {}): RepoPushMirrorView {
  return {
    repoMissing: false,
    archived: false,
    syncing: false,
    syncPending: false,
    mirrors: [],
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  getMock.mockResolvedValue(view())
})

describe('代码同步列表', () => {
  it('逐条显示地址、状态、上次尝试和中文错误摘要，原始错误只在详细错误里', async () => {
    const detail = 'remote: Invalid username or password.\nfatal: Authentication failed for repo'
    getMock.mockResolvedValue(
      view({
        mirrors: [
          mirror(),
          mirror({
            remoteName: 'remote-2',
            url: 'https://gitlab.com/acme/backup.git',
            status: 'failed',
            lastAttemptAt: Date.now(),
            error: {
              code: 'push_mirror_auth_failed',
              message: '目标仓库认证失败：访问令牌无效或没有写权限。',
              detail,
            },
          }),
        ],
      }),
    )

    render(<RepoSyncPanel repoId={1} />)

    expect(await screen.findByText('https://github.com/acme/app.git')).toBeInTheDocument()
    expect(screen.getByText('https://gitlab.com/acme/backup.git')).toBeInTheDocument()
    expect(screen.getByText('正常')).toBeInTheDocument()
    expect(screen.getByText('同步失败')).toBeInTheDocument()
    expect(screen.getByText('目标仓库认证失败：访问令牌无效或没有写权限。')).toBeInTheDocument()
    expect(screen.queryByText(detail)).not.toBeInTheDocument()
    expect(screen.getAllByText(/上次尝试/).length).toBeGreaterThan(0)
    expect(screen.getByText('2 个同步目标')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '同步全部' })).toBeInTheDocument()
    expect(screen.getByText(/代码提交后同步 · 每 2 小时兜底/)).toBeInTheDocument()
    expect(screen.queryByText('以下操作立即生效')).not.toBeInTheDocument()
    // 每条只有删除；没有单条同步 / 编辑 / 替换。
    expect(screen.getAllByRole('button', { name: '删除' })).toHaveLength(2)
    expect(screen.queryByRole('button', { name: /只同步|单条同步|编辑|替换/ })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '查看详细错误' }))
    const sheet = await screen.findByRole('dialog', { name: '详细错误' })
    expect(within(sheet).getByText(/fatal: Authentication failed/)).toBeInTheDocument()
    expect(within(sheet).getByRole('button', { name: '复制' })).toBeInTheDocument()
  })

  it('空状态引导添加，不出现立即生效说明', async () => {
    render(<RepoSyncPanel repoId={1} />)

    expect(await screen.findByText('还没有代码同步')).toBeInTheDocument()
    expect(screen.getByText(/一个代码库可以添加多个同步目标/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '添加同步目标' })).toBeInTheDocument()
    expect(screen.getByText(/代码提交后同步 · 每 2 小时兜底/)).toBeInTheDocument()
    expect(screen.queryByText('以下操作立即生效')).not.toBeInTheDocument()
  })

  it('同步全部调用整仓接口，不做单条同步', async () => {
    getMock.mockResolvedValue(view({ mirrors: [mirror()] }))
    syncMock.mockResolvedValue({ started: true, queued: false })

    render(<RepoSyncPanel repoId={1} />)
    fireEvent.click(await screen.findByRole('button', { name: '同步全部' }))

    await waitFor(() => expect(syncMock).toHaveBeenCalledWith({ repoId: 1 }))
    expect(screen.queryByText(/只同步这条/)).not.toBeInTheDocument()
  })

  it('仓库不存在时只显示代码同步不可用', async () => {
    getMock.mockResolvedValue(view({ repoMissing: true }))

    render(<RepoSyncPanel repoId={1} />)

    expect(await screen.findByText('代码同步不可用')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '添加同步目标' })).not.toBeInTheDocument()
  })
})

describe('添加同步目标', () => {
  it('GitHub 预填 x-access-token，换 host 清空；提交前覆盖确认，添加成功刷新列表', async () => {
    const added = view({ mirrors: [mirror({ url: 'https://gitlab.com/acme/backup.git' })] })
    addMock.mockResolvedValue(added)

    render(<RepoSyncPanel repoId={1} />)
    fireEvent.click(await screen.findByRole('button', { name: '添加同步目标' }))

    const sheet = await screen.findByRole('dialog', { name: '添加同步目标' })
    const urlInput = within(sheet).getByPlaceholderText('https://github.com/you/repo.git')
    const usernameInput = within(sheet).getByPlaceholderText('x-access-token')
    const tokenInput = within(sheet).getByPlaceholderText('访问令牌')

    expect(tokenInput).toHaveAttribute('autocomplete', 'new-password')
    expect(tokenInput).toHaveAttribute('type', 'password')
    expect(within(sheet).getByText(/GitHub 填任意非空值即可/)).toBeInTheDocument()
    expect(within(sheet).getByText(/如果目标是公开仓，所有分支都会公开/)).toBeInTheDocument()

    fireEvent.change(urlInput, { target: { value: 'https://github.com/acme/backup.git' } })
    expect(usernameInput).toHaveValue('x-access-token')

    fireEvent.change(urlInput, { target: { value: 'https://gitlab.com/acme/backup.git' } })
    expect(usernameInput).toHaveValue('')

    fireEvent.change(usernameInput, { target: { value: 'acme' } })
    fireEvent.change(tokenInput, { target: { value: 'secret-token' } })
    fireEvent.click(within(sheet).getByRole('button', { name: '添加同步目标' }))

    const confirm = await screen.findByRole('dialog', { name: '确认添加同步目标' })
    expect(within(confirm).getByText('https://gitlab.com/acme/backup.git')).toBeInTheDocument()
    expect(within(confirm).getByText(/目标仓现有的分支和标签会被覆盖/)).toBeInTheDocument()
    expect(within(confirm).getByText(/目标仓多出的分支和标签会被删除/)).toBeInTheDocument()
    expect(within(confirm).getByText(/目标仓不能有合并请求或其它内容/)).toBeInTheDocument()
    expect(within(confirm).getByText(/必须允许强制覆盖/)).toBeInTheDocument()
    expect(screen.queryByText('添加后不能修改')).not.toBeInTheDocument()

    fireEvent.click(within(confirm).getByRole('button', { name: '覆盖确认并添加' }))

    await waitFor(() =>
      expect(addMock).toHaveBeenCalledWith({
        repoId: 1,
        url: 'https://gitlab.com/acme/backup.git',
        username: 'acme',
        token: 'secret-token',
      }),
    )
    expect(await screen.findByText('1 个同步目标')).toBeInTheDocument()
    expect(screen.getAllByText('https://gitlab.com/acme/backup.git').length).toBeGreaterThan(0)
    expect(toast.success).toHaveBeenCalledWith('已添加同步目标')
    expect(screen.queryByDisplayValue('secret-token')).not.toBeInTheDocument()
  })

  it('覆盖确认取消不发起添加请求', async () => {
    render(<RepoSyncPanel repoId={1} />)
    fireEvent.click(await screen.findByRole('button', { name: '添加同步目标' }))

    const sheet = await screen.findByRole('dialog', { name: '添加同步目标' })
    fireEvent.change(within(sheet).getByPlaceholderText('https://github.com/you/repo.git'), {
      target: { value: 'https://gitlab.com/acme/backup.git' },
    })
    fireEvent.change(within(sheet).getByPlaceholderText('x-access-token'), {
      target: { value: 'acme' },
    })
    fireEvent.change(within(sheet).getByPlaceholderText('访问令牌'), {
      target: { value: 'secret-token' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: '添加同步目标' }))

    const confirm = await screen.findByRole('dialog', { name: '确认添加同步目标' })
    fireEvent.click(within(confirm).getByRole('button', { name: '取消' }))

    expect(addMock).not.toHaveBeenCalled()
    await waitFor(
      () => expect(screen.getByRole('dialog', { name: '添加同步目标' })).toBeInTheDocument(),
      { timeout: 2000 },
    )
  })

  it('添加失败留在整页 Sheet，字段不清空并显示错误', async () => {
    addMock.mockRejectedValue(new Error('添加代码同步失败，请检查目标和令牌'))
    render(<RepoSyncPanel repoId={1} />)
    fireEvent.click(await screen.findByRole('button', { name: '添加同步目标' }))

    const sheet = await screen.findByRole('dialog', { name: '添加同步目标' })
    fireEvent.change(within(sheet).getByPlaceholderText('https://github.com/you/repo.git'), {
      target: { value: 'https://gitlab.com/acme/backup.git' },
    })
    fireEvent.change(within(sheet).getByPlaceholderText('x-access-token'), {
      target: { value: 'acme' },
    })
    fireEvent.change(within(sheet).getByPlaceholderText('访问令牌'), {
      target: { value: 'bad-token' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: '添加同步目标' }))
    fireEvent.click(
      within(await screen.findByRole('dialog', { name: '确认添加同步目标' })).getByRole('button', {
        name: '覆盖确认并添加',
      }),
    )

    const reopened = await screen.findByRole('dialog', { name: '添加同步目标' })
    expect(within(reopened).getByText('添加代码同步失败，请检查目标和令牌')).toBeInTheDocument()
    expect(within(reopened).getByPlaceholderText('https://github.com/you/repo.git')).toHaveValue(
      'https://gitlab.com/acme/backup.git',
    )
    expect(within(reopened).getByPlaceholderText('访问令牌')).toHaveValue('bad-token')
  })
})

describe('删除同步目标', () => {
  async function openDeleteConfirm() {
    getMock.mockResolvedValue(view({ mirrors: [mirror()] }))
    render(<RepoSyncPanel repoId={1} />)
    fireEvent.click(await screen.findByRole('button', { name: '删除' }))
    return screen.findByRole('dialog', { name: '删除这条同步目标？' })
  }

  it('删除前确认展示影响，取消不调用', async () => {
    const confirm = await openDeleteConfirm()
    expect(within(confirm).getByText('https://github.com/acme/app.git')).toBeInTheDocument()
    expect(within(confirm).getByText(/只停止这一条/)).toBeInTheDocument()
    expect(within(confirm).getByText(/目标仓数据不删除/)).toBeInTheDocument()
    expect(within(confirm).getByText(/旧令牌请吊销/)).toBeInTheDocument()

    fireEvent.click(within(confirm).getByRole('button', { name: '取消' }))
    expect(deleteMock).not.toHaveBeenCalled()
  })

  it('确认后只删除这一条并刷新列表', async () => {
    deleteMock.mockResolvedValue(view())
    const confirm = await openDeleteConfirm()
    fireEvent.click(within(confirm).getByRole('button', { name: '删除' }))

    await waitFor(() =>
      expect(deleteMock).toHaveBeenCalledWith({ repoId: 1, remoteName: 'remote-1' }),
    )
    expect(await screen.findByText('还没有代码同步')).toBeInTheDocument()
  })
})
