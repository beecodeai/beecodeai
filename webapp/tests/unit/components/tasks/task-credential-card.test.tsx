import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskCredentialCard } from '@/components/tasks/task-credential-card.js'

const mocks = vi.hoisted(() => ({
  getCredentials: vi.fn(),
  revokeCredential: vi.fn(),
  authorizeCredential: vi.fn(),
  deleteCredential: vi.fn(),
  refreshCredentials: vi.fn(),
  createTemporaryCredentialFromModelProvider: vi.fn(),
}))

vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    task: {
      getCredentials: mocks.getCredentials,
      revokeCredential: mocks.revokeCredential,
      authorizeCredential: mocks.authorizeCredential,
    },
  }),
}))
vi.mock('@/services/credential-store.js', () => ({
  useCredentialStore: {
    getState: () => ({
      deleteCredential: mocks.deleteCredential,
      refreshCredentials: mocks.refreshCredentials,
      createTemporaryCredentialFromModelProvider: mocks.createTemporaryCredentialFromModelProvider,
    }),
  },
}))

const candidates = vi.hoisted(() => ({
  items: [] as Array<{ id: number; label: string }>,
  groups: [] as Array<{ key: string; title: string; items: Array<{ id: number; label: string }> }>,
  autoIds: [] as number[],
  loaded: true,
  error: null as string | null,
}))
vi.mock('@/components/tasks/use-credential-candidates.js', () => ({
  useCredentialCandidates: () => candidates,
}))

// 用 stub 渲染弹层内容：真实 PickerModal 是浮层，单测只关心分组、置灰、空态与选中回调。
const providerGroup = vi.hoisted(() => ({
  current: null as {
    key: string
    title: string
    defaultExpanded?: boolean
    items: Array<{ id: string | number; label: string }>
  } | null,
}))
vi.mock('@/components/tasks/use-model-provider-candidates.js', () => ({
  useModelProviderCandidates: () => providerGroup.current,
  parseModelProviderPickerId: (value: string | number | null | undefined) =>
    typeof value === 'string' && value.startsWith('provider:')
      ? Number(value.slice('provider:'.length))
      : null,
}))
const pickerProps = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }))
vi.mock('@/components/picker-modal.js', () => ({
  PickerModal: (props: {
    visible: boolean
    groups: Array<{
      key: string
      title: string
      items: Array<{ id: number; label: string; disabled?: boolean; disabledDescription?: string }>
    }>
    emptyText?: string
    emptyAction?: { label: string; onClick: () => void }
    onSelect?: (item: { id: number; label: string }) => void
  }) => {
    pickerProps.current = props as unknown as Record<string, unknown>
    if (!props.visible) return null
    return (
      <div data-testid="picker">
        {props.groups.map((group) => (
          <div key={group.key}>
            <div>{group.title}</div>
            {group.items.map((item) => (
              <button
                key={String(item.id)}
                type="button"
                disabled={item.disabled}
                onClick={() => props.onSelect?.(item)}
              >
                {item.label}
                {item.disabled ? ' ' + String(item.disabledDescription) : ''}
              </button>
            ))}
          </div>
        ))}
        {props.groups.length === 0 && <div>{props.emptyText}</div>}
        {props.groups.length === 0 && props.emptyAction && (
          <button type="button" onClick={props.emptyAction.onClick}>
            {props.emptyAction.label}
          </button>
        )}
      </div>
    )
  },
}))

const ITEMS = [
  {
    id: 1,
    name: '部署上传凭证',
    source: 'personal',
    teamName: null,
    available: true,
    availableReason: null,
  },
  {
    id: 2,
    name: 'v6 发布密钥',
    source: 'team',
    teamName: 'beecodeai',
    available: true,
    availableReason: null,
  },
  {
    id: 3,
    name: 'LLM API Key',
    source: 'auto',
    teamName: 'beecodeai',
    available: true,
    availableReason: null,
  },
  {
    id: 5,
    name: '临时令牌',
    source: 'task',
    teamName: null,
    available: false,
    availableReason: 'task_closed',
  },
  {
    id: 6,
    name: '临时可用',
    source: 'task',
    teamName: null,
    available: true,
    availableReason: null,
  },
]

const GROUPS = [
  {
    key: 'team:2',
    title: '当前团队 · beecodeai',
    items: [
      { id: 2, label: 'v6 发布密钥' },
      { id: 3, label: 'LLM API Key' },
      { id: 9, label: '生产库只读账号' },
    ],
  },
  { key: 'personal', title: '个人凭证', items: [{ id: 1, label: '部署上传凭证' }] },
]

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getCredentials.mockResolvedValue({ items: ITEMS })
  mocks.authorizeCredential.mockResolvedValue({ taskId: 1, credentialId: 9, authorized: true })
  candidates.groups = GROUPS
  candidates.loaded = true
  candidates.error = null
  providerGroup.current = null
  mocks.createTemporaryCredentialFromModelProvider.mockResolvedValue({
    credentialId: 77,
    name: '模型配置 · 智谱 GLM',
    sizeBytes: 120,
    createdAt: 1,
  })
})

function renderCard(props: Partial<{ closed: boolean; canEdit: boolean; canAdd: boolean }> = {}) {
  return render(
    <MemoryRouter>
      <TaskCredentialCard
        taskId={1}
        teamId={2}
        closed={false}
        canEdit={true}
        canAdd={true}
        {...props}
      />
    </MemoryRouter>,
  )
}

describe('TaskCredentialCard', () => {
  it('渲染名称、来源徽标与不可用原因', async () => {
    renderCard()
    expect(await screen.findByText('部署上传凭证')).toBeTruthy()
    expect(screen.getByText('个人')).toBeTruthy()
    expect(screen.getByText('beecodeai')).toBeTruthy()
    expect(screen.getByText('beecodeai · 自动')).toBeTruthy()
    expect(screen.getAllByText('任务临时')).toHaveLength(2)
    expect(screen.getByText('任务已关闭')).toBeTruthy()
    expect(screen.getAllByText('移除')).toHaveLength(3)
    expect(screen.getAllByText('删除')).toHaveLength(2)
    // 软删除的凭证不应显示「已删除」标记
    expect(screen.queryByText('已删除')).toBeNull()
  })

  it('只有可添加时才出现「+ 添加凭证」', async () => {
    const view = renderCard()
    await screen.findByText('部署上传凭证')
    expect(screen.getByText('+ 添加凭证')).toBeInTheDocument()
    view.unmount()

    renderCard({ canAdd: false })
    await screen.findByText('部署上传凭证')
    expect(screen.queryByText('+ 添加凭证')).toBeNull()
  })

  it('弹层里已添加的置灰标「已添加」，点可用项走 task/authorizeCredential', async () => {
    renderCard()
    await screen.findByText('部署上传凭证')
    fireEvent.click(screen.getByText('+ 添加凭证'))

    const already = screen.getByRole('button', { name: 'v6 发布密钥 已添加' })
    expect(already).toBeDisabled()
    expect(screen.getByRole('button', { name: '生产库只读账号' })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: '生产库只读账号' }))
    await waitFor(() =>
      expect(mocks.authorizeCredential).toHaveBeenCalledWith({ taskId: 1, credentialId: 9 }),
    )
    expect(mocks.refreshCredentials).toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByTestId('picker')).toBeNull())
  })

  it('候选加载失败时弹层显示失败与重试，不显示成「暂无可用凭证」', async () => {
    candidates.error = '网络错误'
    candidates.groups = []
    renderCard()
    await screen.findByText('部署上传凭证')
    fireEvent.click(screen.getByText('+ 添加凭证'))

    expect(screen.getByText('凭证加载失败')).toBeInTheDocument()
    expect(screen.queryByText('暂无可用凭证')).toBeNull()
    fireEvent.click(screen.getByText('重试'))
    expect(mocks.refreshCredentials).toHaveBeenCalled()
  })

  it('有候选时不给「去凭证页新建」（搜索无命中、全部已添加都不该出现）', async () => {
    renderCard()
    await screen.findByText('部署上传凭证')
    fireEvent.click(screen.getByText('+ 添加凭证'))
    expect(pickerProps.current?.emptyAction).toBeUndefined()
    expect(screen.queryByText('去凭证页新建')).toBeNull()

    // 全部已添加：所有候选都置灰，仍然不给下一步按钮
    const view = renderCard()
    await screen.findAllByText('部署上传凭证')
    fireEvent.click(screen.getAllByText('+ 添加凭证')[1] as HTMLElement)
    const buttons = screen.getAllByRole('button').filter((b) => b.hasAttribute('disabled'))
    expect(buttons.length).toBeGreaterThan(0)
    expect(pickerProps.current?.emptyAction).toBeUndefined()
    view.unmount()
  })

  it('模型配置分组排在最后，选中后生成任务临时凭证', async () => {
    providerGroup.current = {
      key: 'model-provider',
      title: '模型配置',
      defaultExpanded: true,
      items: [{ id: 'provider:7', label: '智谱 GLM' }],
    }
    renderCard()
    await screen.findByText('部署上传凭证')
    fireEvent.click(screen.getByText('+ 添加凭证'))
    const groups = pickerProps.current?.groups as Array<{ title: string }>
    expect(groups.at(-1)?.title).toBe('模型配置')
    fireEvent.click(screen.getByRole('button', { name: '智谱 GLM' }))
    await waitFor(() =>
      expect(mocks.createTemporaryCredentialFromModelProvider).toHaveBeenCalledWith({
        taskId: 1,
        modelProviderId: 7,
      }),
    )
    expect(mocks.refreshCredentials).toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByTestId('picker')).toBeNull())
  })

  it('关闭态与无权限态只读，不出现添加入口', async () => {
    const view = renderCard({ closed: true })
    await screen.findByText('部署上传凭证')
    expect(screen.queryAllByText('移除')).toHaveLength(0)
    expect(screen.queryByText('+ 添加凭证')).toBeNull()
    view.unmount()

    renderCard({ canEdit: false })
    await screen.findByText('部署上传凭证')
    expect(screen.queryByText('+ 添加凭证')).toBeNull()
  })

  it('一个凭证都没有时提示去凭证页新建', async () => {
    candidates.groups = []
    candidates.error = null
    renderCard()
    await screen.findByText('部署上传凭证')
    fireEvent.click(screen.getByText('+ 添加凭证'))
    expect(screen.getByText('暂无可用凭证')).toBeInTheDocument()
    expect(screen.getByText('去凭证页新建')).toBeInTheDocument()
  })

  it('移除个人/团队凭证走 task/revokeCredential，删除任务临时凭证走 credential/delete', async () => {
    mocks.revokeCredential.mockResolvedValue({ taskId: 1, credentialId: 1, revoked: true })
    mocks.deleteCredential.mockResolvedValue(undefined)
    renderCard()
    await screen.findByText('部署上传凭证')

    fireEvent.click(screen.getAllByText('移除')[0] as HTMLElement)
    await waitFor(() =>
      expect(mocks.revokeCredential).toHaveBeenCalledWith({ taskId: 1, credentialId: 1 }),
    )
    expect(mocks.refreshCredentials).toHaveBeenCalled()

    fireEvent.click(screen.getAllByText('删除')[0] as HTMLElement)
    await waitFor(() => expect(mocks.deleteCredential).toHaveBeenCalledWith(5))
  })

  it('加载中与加载失败都不给添加，失败可重试', async () => {
    let resolveLoad!: (value: { items: typeof ITEMS }) => void
    mocks.getCredentials.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveLoad = resolve
      }),
    )
    const view = renderCard()
    expect(screen.getByText('凭证加载中…')).toBeInTheDocument()
    expect(screen.queryByText('+ 添加凭证')).toBeNull()
    resolveLoad({ items: ITEMS })
    await screen.findByText('部署上传凭证')
    view.unmount()

    mocks.getCredentials.mockRejectedValueOnce(new Error('boom'))
    renderCard()
    expect(await screen.findByText('凭证加载失败')).toBeInTheDocument()
    expect(screen.queryByText('+ 添加凭证')).toBeNull()

    mocks.getCredentials.mockResolvedValue({ items: ITEMS })
    fireEvent.click(screen.getByText('重试'))
    await screen.findByText('部署上传凭证')
    expect(screen.getByText('+ 添加凭证')).toBeInTheDocument()
  })

  it('空态：可添加时只保留添加入口；没有添加入口时整卡不渲染', async () => {
    mocks.getCredentials.mockResolvedValue({ items: [] })
    const view = renderCard()
    expect(await screen.findByText('+ 添加凭证')).toBeInTheDocument()
    expect(screen.queryByText('暂无生效凭证')).toBeNull()
    expect(screen.queryByText('在对话中引用凭证即可授权')).toBeNull()
    view.unmount()

    renderCard({ canAdd: false })
    await waitFor(() => expect(screen.queryByText('任务凭证')).toBeNull())
    expect(screen.queryByText('暂无生效凭证')).toBeNull()
  })
})
