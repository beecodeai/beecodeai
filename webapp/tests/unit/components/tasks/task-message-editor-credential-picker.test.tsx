import { render, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskMessageEditor } from '@/components/tasks/task-message-editor.js'
import type { CredentialSummary } from '@/lib/sdk/modules/credential.js'
import { useCredentialStore } from '@/services/credential-store.js'
import type { TaskDraftAttachment } from '@/services/task-draft-store.js'

const mocks = vi.hoisted(() => {
  const list = vi.fn()
  return {
    list,
    // getClient 必须返回稳定对象：store 以 client 身份变化判断是否重置缓存。
    client: {
      credential: { list },
      repo: { list: () => Promise.resolve([]) },
      attachment: { upload: vi.fn() },
    },
    pickerProps: null as {
      items?: { label: string; tag?: string }[]
      [key: string]: unknown
    } | null,
  }
})

vi.mock('@/components/mention-editor.js', () => ({
  MentionEditor: () => <div />,
}))

vi.mock('@/components/picker-modal.js', () => ({
  PickerModal: (props: Record<string, unknown>) => {
    // RepoPicker 也基于 PickerModal，这里只捕获凭证 picker，避免被覆盖
    if (props.title === '引用凭证') mocks.pickerProps = props as typeof mocks.pickerProps
    return props.visible ? <div data-testid="picker" /> : null
  },
}))

vi.mock('@/app/app-controller.js', () => ({
  useOptionalAppRuntime: () => ({ user: { id: 1 } }),
}))

vi.mock('@/services/agent-client.js', () => ({
  getClient: () => mocks.client,
}))

function credential(patch: {
  id: number
  name: string
  scope: 'personal' | 'repo'
  ownerUserId?: number | null
  ownerRepoId?: number | null
  ownerRepoName?: string | null
  frozen?: boolean
}): CredentialSummary {
  return {
    description: '',
    instructions: '',
    envConfigured: false,
    repoId: null,
    ownerRepoId: null,
    ownerRepoName: null,
    ownerUserId: null,
    ownerName: null,
    taskId: null,
    taskTitle: null,
    autoMaterialize: false,
    canManage: false,
    canDelete: false,
    frozen: false,
    files: [],
    createdAt: 0,
    updatedAt: 0,
    ...patch,
  } as CredentialSummary
}

const MINE: CredentialSummary[] = [
  credential({ id: 12, name: 'Alpha 个人', scope: 'personal', ownerUserId: 1 }),
  credential({ id: 11, name: 'Zeta 个人', scope: 'personal', ownerUserId: 1 }),
  credential({ id: 13, name: '别人的个人', scope: 'personal', ownerUserId: 2 }),
]

const REPO: CredentialSummary[] = [
  credential({ id: 21, name: 'B 凭证', scope: 'repo', ownerRepoId: 2, ownerRepoName: 'beta' }),
  credential({ id: 22, name: 'A 凭证', scope: 'repo', ownerRepoId: 2, ownerRepoName: 'beta' }),
  credential({ id: 23, name: 'C 凭证', scope: 'repo', ownerRepoId: 3, ownerRepoName: 'alpha' }),
  credential({
    id: 24,
    name: '冻结的',
    scope: 'repo',
    ownerRepoId: 2,
    ownerRepoName: 'beta',
    frozen: true,
  }),
]

function Harness({ repoId, allowTemporary = true }: { repoId?: number; allowTemporary?: boolean }) {
  const [attachments, setAttachments] = useState<TaskDraftAttachment[]>([])
  return (
    <TaskMessageEditor
      taskId={1}
      text=""
      onTextChange={() => undefined}
      attachments={attachments}
      onAttachmentsChange={setAttachments}
      repoId={repoId}
      allowTemporaryCredentials={allowTemporary}
    />
  )
}

describe('TaskMessageEditor credential picker candidates', () => {
  beforeEach(() => {
    mocks.pickerProps = null
    mocks.list.mockReset()
    mocks.list.mockImplementation((params?: { repoId?: number }) =>
      Promise.resolve(params?.repoId === undefined ? MINE : REPO),
    )
    // 每个用例从空 store 开始，避免用例间共享缓存。
    useCredentialStore.getState().reset()
  })

  it('代码库凭证在前（按库名→凭证名），个人在后（按名称）', async () => {
    render(<Harness repoId={2} />)
    await waitFor(() => expect(mocks.pickerProps?.items?.length).toBe(5))

    expect(mocks.pickerProps?.items?.map((item) => item.label)).toEqual([
      'C 凭证',
      'A 凭证',
      'B 凭证',
      'Alpha 个人',
      'Zeta 个人',
    ])
    expect(mocks.list).toHaveBeenCalledWith({ repoId: 2 })
    expect(mocks.list).toHaveBeenCalledWith()
  })

  it('排除别人的个人凭证与冻结的库凭证', async () => {
    render(<Harness repoId={2} />)
    await waitFor(() => expect(mocks.pickerProps?.items?.length).toBe(5))
    const labels = mocks.pickerProps?.items?.map((item) => item.label) ?? []
    expect(labels).not.toContain('别人的个人')
    expect(labels).not.toContain('冻结的')
  })

  it('每行带归属标签：库凭证用库名，个人用「个人」', async () => {
    render(<Harness repoId={2} />)
    await waitFor(() => expect(mocks.pickerProps?.items?.length).toBe(5))
    expect(mocks.pickerProps?.items?.map((item) => item.tag)).toEqual([
      'alpha',
      'beta',
      'beta',
      '个人',
      '个人',
    ])
  })

  it('任务详情提供 2 字 tab：凭证 / 临时', async () => {
    render(<Harness repoId={2} />)
    await waitFor(() => expect(mocks.pickerProps).not.toBeNull())
    expect(mocks.pickerProps?.primaryTabLabel).toBe('凭证')
    expect((mocks.pickerProps?.secondaryTab as { label?: string } | undefined)?.label).toBe('临时')
  })

  it('没有临时凭证入口时不传 secondaryTab', async () => {
    render(<Harness repoId={2} allowTemporary={false} />)
    await waitFor(() => expect(mocks.pickerProps).not.toBeNull())
    expect(mocks.pickerProps?.secondaryTab).toBeUndefined()
  })

  it('没有 repoId 时只取个人凭证', async () => {
    render(<Harness />)
    await waitFor(() => expect(mocks.pickerProps?.items?.length).toBe(2))
    expect(mocks.pickerProps?.items?.map((item) => item.label)).toEqual(['Alpha 个人', 'Zeta 个人'])
    expect(mocks.pickerProps?.items?.map((item) => item.tag)).toEqual(['个人', '个人'])
  })
})
