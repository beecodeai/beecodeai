import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskCredentialCard } from '@/components/tasks/task-credential-card.js'

const mocks = vi.hoisted(() => ({
  getCredentials: vi.fn(),
}))

vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({ task: { getCredentials: mocks.getCredentials } }),
}))
vi.mock('@/components/tasks/use-credential-candidates.js', () => ({
  useCredentialCandidates: () => ({ items: [], autoIds: [], loaded: true }),
}))
vi.mock('@/components/picker-modal.js', () => ({ PickerModal: () => null }))

const ITEMS = [
  { id: 1, name: '部署上传凭证', source: 'personal', ownerRepoName: null, available: true },
  {
    id: 2,
    name: 'v6 发布密钥',
    source: 'repo',
    ownerRepoName: 'beecodeai',
    available: true,
  },
  {
    id: 3,
    name: 'LLM API Key',
    source: 'auto',
    ownerRepoName: 'beecodeai',
    available: true,
  },
  { id: 4, name: '旧密钥', source: 'repo', ownerRepoName: 'old', available: false },
]

beforeEach(() => {
  mocks.getCredentials.mockReset()
  mocks.getCredentials.mockResolvedValue({ items: ITEMS })
})

function renderCard(patch: Record<string, unknown> = {}) {
  const onDraftChange = vi.fn()
  const view = render(
    <TaskCredentialCard
      taskId={1}
      repoId={1}
      credentialIds={[1, 2, 3, 4]}
      isRecurring={true}
      isPending={true}
      canEdit={true}
      onDraftChange={onDraftChange}
      {...patch}
    />,
  )
  return { ...view, onDraftChange }
}

describe('TaskCredentialCard', () => {
  it('renders name + source tag and marks unavailable as 已失效', async () => {
    renderCard()
    expect(await screen.findByText('部署上传凭证')).toBeTruthy()
    expect(screen.getByText('个人')).toBeTruthy()
    expect(screen.getByText('库级自动授权')).toBeTruthy()
    expect(screen.getByText('beecodeai')).toBeTruthy()
    expect(screen.getByText('已失效')).toBeTruthy()
    expect(screen.getAllByText('移除')).toHaveLength(4)
  })

  it('lays out add/remove per task state', async () => {
    const closed = renderCard({ canEdit: false })
    await screen.findByText('部署上传凭证')
    expect(screen.queryAllByText('移除')).toHaveLength(0)
    expect(screen.getByText('已关闭任务只读。')).toBeInTheDocument()
    expect(screen.queryByText('+ 添加凭证')).toBeNull()
    closed.unmount()

    const running = renderCard({ isPending: false })
    await screen.findByText('部署上传凭证')
    expect(screen.queryAllByText('移除')).toHaveLength(0)
    expect(screen.getByText('运行中添加凭证，请在任务对话里引用。')).toBeInTheDocument()
    expect(screen.queryByText('+ 添加凭证')).toBeNull()
    running.unmount()

    const nonRecurring = renderCard({ isRecurring: false })
    await screen.findByText('部署上传凭证')
    expect(screen.queryByText('+ 添加凭证')).toBeNull()
    expect(screen.getAllByText('移除')).toHaveLength(4)
    nonRecurring.unmount()

    renderCard()
    await screen.findByText('部署上传凭证')
    expect(screen.getByText('+ 添加凭证')).toBeInTheDocument()
  })

  it('edits a local draft and reports it upward on remove', async () => {
    const view = renderCard()
    await screen.findByText('部署上传凭证')
    fireEvent.click(screen.getAllByText('移除')[0] as HTMLElement)
    expect(view.onDraftChange).toHaveBeenLastCalledWith([2, 3, 4])
    expect(screen.queryByText('部署上传凭证')).toBeNull()
  })

  it('does not offer add while loading and retries after a load failure', async () => {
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
    expect(await screen.findByText('凭证加载失败，点此重试')).toBeInTheDocument()
    expect(screen.queryByText('+ 添加凭证')).toBeNull()

    mocks.getCredentials.mockResolvedValue({ items: ITEMS })
    fireEvent.click(screen.getByText('凭证加载失败，点此重试'))
    await screen.findByText('部署上传凭证')
    await waitFor(() => expect(screen.getByText('+ 添加凭证')).toBeTruthy())
  })
})
