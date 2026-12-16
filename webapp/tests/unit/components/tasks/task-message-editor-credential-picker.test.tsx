import { act, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskMessageEditor } from '@/components/tasks/task-message-editor.js'
import type { CredentialSummary } from '@/lib/sdk/modules/credential.js'
import { useCredentialStore } from '@/services/credential-store.js'
import { useProviderStore } from '@/services/provider-store.js'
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
      groups?: {
        key: string
        title: string
        defaultExpanded?: boolean
        items: { label: string; tag?: string }[]
      }[]
      loading?: boolean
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
  scope: 'personal' | 'team' | 'task'
  teamId?: number | null
  teamName?: string | null
  ownerUserId?: number | null
  frozen?: boolean
}): CredentialSummary {
  return {
    description: '',
    instructions: '',
    envConfigured: false,
    scope: 'personal',
    teamId: null,
    teamName: null,
    ownerUserId: null,
    ownerName: null,
    taskId: null,
    taskTitle: null,
    autoMaterialize: false,
    taskCount: 0,
    frozen: false,
    files: [],
    createdAt: 0,
    updatedAt: 0,
    ...patch,
  }
}

const VISIBLE: CredentialSummary[] = [
  credential({ id: 12, name: 'Alpha 个人', scope: 'personal', ownerUserId: 1 }),
  credential({ id: 11, name: 'Zeta 个人', scope: 'personal', ownerUserId: 1 }),
  credential({ id: 13, name: '别人的个人', scope: 'personal', ownerUserId: 2 }),
  credential({ id: 21, name: 'B 凭证', scope: 'team', teamId: 2, teamName: 'beta' }),
  credential({ id: 22, name: 'A 凭证', scope: 'team', teamId: 2, teamName: 'beta' }),
  credential({ id: 23, name: 'C 凭证', scope: 'team', teamId: 3, teamName: 'alpha' }),
  credential({
    id: 24,
    name: '冻结的',
    scope: 'team',
    teamId: 2,
    teamName: 'beta',
    frozen: true,
  }),
]

function Harness({
  repoId,
  teamId,
  allowTemporary = true,
}: {
  repoId?: number
  teamId?: number
  allowTemporary?: boolean
}) {
  const [attachments, setAttachments] = useState<TaskDraftAttachment[]>([])
  return (
    <TaskMessageEditor
      taskId={1}
      text=""
      onTextChange={() => undefined}
      attachments={attachments}
      onAttachmentsChange={setAttachments}
      repoId={repoId}
      teamId={teamId}
      allowTemporaryCredentials={allowTemporary}
    />
  )
}

describe('TaskMessageEditor credential picker candidates', () => {
  beforeEach(() => {
    mocks.pickerProps = null
    mocks.list.mockReset()
    mocks.list.mockResolvedValue(VISIBLE)
    // 每个用例从空 store 开始，避免用例间共享缓存。
    useCredentialStore.getState().reset()
    useProviderStore.setState({ providers: [], loaded: false, loading: false, error: null })
  })

  it('当前团队第一、个人第二、其他团队按团队名排在后面', async () => {
    render(<Harness repoId={2} teamId={2} />)
    await waitFor(() => expect(mocks.pickerProps?.groups?.length).toBe(3))

    expect(mocks.pickerProps?.groups?.map((group) => group.title)).toEqual([
      '当前团队 · beta',
      '个人凭证',
      'alpha',
    ])
    expect(mocks.pickerProps?.groups?.map((group) => group.defaultExpanded)).toEqual([
      true,
      true,
      false,
    ])
    expect(
      mocks.pickerProps?.groups?.map((group) => group.items.map((item) => item.label)),
    ).toEqual([['A 凭证', 'B 凭证'], ['Alpha 个人', 'Zeta 个人'], ['C 凭证']])
    // 候选与代码库无关：只拉一次全局 credential/list。
    expect(mocks.list).toHaveBeenCalledTimes(1)
    expect(mocks.list).toHaveBeenCalledWith()
  })

  it('排除别人的个人凭证与冻结凭证', async () => {
    render(<Harness repoId={2} teamId={2} />)
    await waitFor(() => expect(mocks.pickerProps?.groups?.length).toBe(3))
    const labels = mocks.pickerProps?.groups?.flatMap((group) =>
      group.items.map((item) => item.label),
    )
    expect(labels).not.toContain('别人的个人')
    expect(labels).not.toContain('冻结的')
  })

  it('组内不再重复归属标签，归属由组标题表达', async () => {
    render(<Harness repoId={2} teamId={2} />)
    await waitFor(() => expect(mocks.pickerProps?.groups?.length).toBe(3))
    expect(
      mocks.pickerProps?.groups
        ?.flatMap((group) => group.items)
        .every((item) => item.tag === undefined),
    ).toBe(true)
  })

  it('加载完成前把 loading 传给弹层，完成后收起', async () => {
    let resolveList: (value: CredentialSummary[]) => void = () => undefined
    mocks.list.mockReturnValue(
      new Promise<CredentialSummary[]>((resolve) => {
        resolveList = resolve
      }),
    )
    render(<Harness repoId={2} teamId={2} />)
    await waitFor(() => expect(mocks.pickerProps).not.toBeNull())
    expect(mocks.pickerProps?.loading).toBe(true)
    resolveList(VISIBLE)
    await waitFor(() => expect(mocks.pickerProps?.loading).toBe(false))
  })

  it('任务详情提供 2 字 tab：凭证 / 临时', async () => {
    render(<Harness repoId={2} teamId={2} />)
    await waitFor(() => expect(mocks.pickerProps).not.toBeNull())
    expect(mocks.pickerProps?.primaryTabLabel).toBe('凭证')
    expect((mocks.pickerProps?.secondaryTab as { label?: string } | undefined)?.label).toBe('临时')
  })

  it('没有临时凭证入口时不传 secondaryTab', async () => {
    render(<Harness repoId={2} teamId={2} allowTemporary={false} />)
    await waitFor(() => expect(mocks.pickerProps).not.toBeNull())
    expect(mocks.pickerProps?.secondaryTab).toBeUndefined()
  })

  it('模型配置放在最后一个分组，选中后只暂存不写正文', async () => {
    useProviderStore.setState({
      providers: [
        {
          id: 7,
          name: '智谱 GLM',
          ownerUserId: 1,
          modelApis: ['anthropic.messages'],
          models: [{ id: 'glm-5.4', contextWindow: null }],
          order: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      loaded: true,
      loading: false,
      error: null,
    })
    render(<Harness repoId={2} teamId={2} />)
    await waitFor(() => expect(mocks.pickerProps?.groups?.length).toBe(4))
    expect(mocks.pickerProps?.groups?.map((group) => group.title)).toEqual([
      '当前团队 · beta',
      '个人凭证',
      'alpha',
      '模型配置',
    ])
    expect(mocks.pickerProps?.groups?.at(-1)?.items).toEqual([
      expect.objectContaining({ id: 'provider:7', label: '智谱 GLM' }),
    ])
    expect(mocks.pickerProps?.groups?.at(-1)?.items[0]).not.toHaveProperty('subtitle')

    act(() => {
      ;(
        mocks.pickerProps as { onSelect?: (item: { id: string; label: string }) => void } | null
      )?.onSelect?.({ id: 'provider:7', label: '智谱 GLM' })
    })
    await waitFor(() => expect(screen.getByText('模型配置 · 智谱 GLM')).toBeInTheDocument())
  })

  it('没有任务团队时不显示当前团队组：个人在前，团队按名称在后面', async () => {
    render(<Harness />)
    await waitFor(() => expect(mocks.pickerProps?.groups?.length).toBe(3))
    expect(mocks.pickerProps?.groups?.map((group) => group.title)).toEqual([
      '个人凭证',
      'alpha',
      'beta',
    ])
    expect(mocks.pickerProps?.groups?.map((group) => group.defaultExpanded)).toEqual([
      true,
      false,
      false,
    ])
  })
})
