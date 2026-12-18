import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskConfig, TaskEvent } from '@/lib/schemas/task-events'

const taskList = vi.hoisted(() => ({
  prepareResize: vi.fn(),
  scrollToIndex: vi.fn(),
  mountCount: 0,
}))

const attachmentContent = vi.hoisted(() => ({
  markdown: '# 父文档\n\n![子图](https://example.com/nested.png)',
}))

vi.mock('@/pages/tasks/task-virtual-list', async () => {
  const { forwardRef, useEffect, useImperativeHandle } = await import('react')
  const MockTaskList = forwardRef<
    unknown,
    { data?: unknown[]; itemContent?: (index: number, item: unknown) => React.ReactNode }
  >(({ data = [], itemContent }, ref) => {
    useImperativeHandle(ref, () => ({
      prepareResize: taskList.prepareResize,
      scrollToIndex: taskList.scrollToIndex,
    }))
    useEffect(() => {
      taskList.mountCount += 1
    }, [])
    return (
      <div data-testid="taskList">
        {data.map((item, index) => (
          <div key={(item as { id: string | number }).id}>{itemContent?.(index, item)}</div>
        ))}
      </div>
    )
  })
  return { TaskVirtualList: MockTaskList }
})

vi.mock('@/components/markdown/markdown-renderer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/markdown/markdown-renderer.js')>()
  return {
    ...actual,
    MarkdownRenderer: (props: {
      content: string
      onPreviewRequest?: (
        target:
          | { kind: 'image'; url: string; alt: string; galleryKey?: string }
          | { kind: 'text'; attachmentSrc: string; filename: string; typeFilename: string },
      ) => void
      imagePreviewKeyPrefix?: string
    }) => {
      // 附件预览里的父文档要用真实 markdown 渲染（测试要找到 heading）；其余场景用按钮模拟触发预览。
      if (props.content.includes('父文档')) return <actual.MarkdownRenderer {...props} />
      return (
        <button
          type="button"
          onClick={() => {
            if (props.content.includes('[文档]')) {
              props.onPreviewRequest?.({
                kind: 'text',
                attachmentSrc: 'mention://attachment/1.md',
                filename: '父文档.md',
                typeFilename: 'parent.md',
              })
              return
            }
            const match = /!\[([^\]]*)\]\(([^)]+)\)/.exec(props.content)
            props.onPreviewRequest?.({
              kind: 'image',
              url: match?.[2] ?? 'http://example.com/preview.png',
              alt: match?.[1] ?? '预览图',
              ...(props.imagePreviewKeyPrefix
                ? { galleryKey: `${props.imagePreviewKeyPrefix}:${props.content.indexOf('![')}` }
                : {}),
            })
          }}
        >
          打开预览
        </button>
      )
    },
  }
})
vi.mock('@/components/page-layout', () => ({
  PageLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('@/components/tasks/agent-button-row', () => ({
  AgentButtonRow: () => <div data-testid="agent-row">agents</div>,
}))
vi.mock('@/components/tasks/task-detail-header', () => ({
  TaskDetailHeader: () => <div data-testid="task-header">header</div>,
}))
vi.mock('@/components/tasks/task-input-bar', () => ({
  TaskInputBar: () => <input data-testid="task-input" aria-label="评论输入" />,
}))
vi.mock('@/lib/performance-profiler', () => ({
  PerformanceProfiler: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
vi.mock('@/pages/tasks/use-task-detail-actions', () => ({
  useTaskDetailActions: () => ({
    handleSend: vi.fn(),
    handleRetry: vi.fn(),
    handleClose: vi.fn(),
    handleReopen: vi.fn(),
    handleAgentClick: vi.fn(),
    handleMentionClick: vi.fn(),
    handleTrigger: vi.fn(),
    handleAutoFollowUpChange: vi.fn(),
    memorySheetId: null,
    closeMemorySheet: vi.fn(),
    autoFollowUpPending: false,
    triggering: false,
    closing: false,
    reopening: false,
  }),
}))

const taskStore = {
  taskById: {} as Record<string, TaskConfig>,
  eventLogs: {} as Record<string, TaskEvent[]>,
  pullRequestStates: {},
  sending: false,
  loadTask: vi.fn(),
  markAsRead: vi.fn(),
  setOpenDetailTaskId: vi.fn(),
}

vi.mock('@/services/task-store', () => ({
  useTaskStore: (selector?: (state: typeof taskStore) => unknown) =>
    selector ? selector(taskStore) : taskStore,
}))
vi.mock('@/services/session-store', () => ({
  useSessionStore: (selector: (state: unknown) => unknown) =>
    selector({ fetchSessions: vi.fn(), sessionIdsByTask: {}, loadedTaskIds: {} }),
}))
vi.mock('@/services/agent-store', () => ({
  useAgentStore: () => ({ agents: [], fetchAgents: vi.fn() }),
}))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    file: {
      createAccessUrl: vi.fn().mockResolvedValue({
        accessPath: 'https://server.test/api/attachment/1.md',
      }),
      readAccess: vi.fn(() =>
        Promise.resolve(
          new Response(attachmentContent.markdown, {
            headers: { 'content-type': 'text/markdown; charset=utf-8' },
          }),
        ),
      ),
      getMetadata: vi.fn().mockResolvedValue({
        mediaType: 'text/markdown; charset=utf-8',
        sizeBytes: attachmentContent.markdown.length,
        filename: 'proposal.md',
      }),
    },
    pullRequest: { resolveLinks: vi.fn().mockResolvedValue({ items: [] }) },
  }),
}))

import { TaskDetail } from '@/pages/tasks/detail'

function createTask(id: number, description = ''): TaskConfig {
  return {
    id,
    repoId: 'repo-1',
    title: String(id),
    description,
    status: 'open',
    agentIds: [],
    pausedAgentIds: [],
    executorAgentId: null,
    reviewerAgentId: null,
    workflowStage: 'discussing',
    privilegedMode: false,
    lastEventId: null,
    parentTaskId: null,
    parentTitle: null,
    relatedIds: [],
    createdAt: 1,
    updatedAt: 1,
    closedAt: null,
    isRecurring: false,
    recurrenceRule: null,
    dtstart: null,
    nextRunAt: null,
    lastTriggeredAt: null,
    recurringAgentIds: [],
  }
}

function createComment(taskId: number, id: number): TaskEvent {
  return {
    id,
    taskId: taskId,
    type: 'comment',
    authorId: 'boss',
    authorType: 'user',
    createdAt: id,
    content: `comment ${id}`,
  }
}

function createWorkflowActionWithImage(taskId: number, id: number): TaskEvent {
  return {
    id,
    taskId: taskId,
    type: 'workflow_action',
    workflowAction: 'request-review',
    oldStage: 'developing',
    newStage: 'reviewing',
    authorId: 'example',
    authorType: 'agent',
    createdAt: id,
    content: '![成果截图](http://example.com/preview.png)',
  }
}

function createTaskCreated(taskId: number, id: number, content: string): TaskEvent {
  return {
    id,
    taskId,
    type: 'task_created',
    authorId: 'boss',
    authorType: 'user',
    createdAt: id,
    content,
  }
}

function TaskNavigation() {
  const navigate = useNavigate()
  return (
    <>
      <button type="button" onClick={() => navigate('/home/tasks/101')}>
        A
      </button>
      <button type="button" onClick={() => navigate('/home/tasks/102')}>
        B
      </button>
    </>
  )
}

function TaskDetailRoute() {
  return (
    <MemoryRouter initialEntries={['/home/tasks/101']}>
      <TaskNavigation />
      <Routes>
        <Route path="/home/tasks/:id" element={<TaskDetail />} />
      </Routes>
    </MemoryRouter>
  )
}

describe('TaskDetail initial scroll', () => {
  beforeEach(() => {
    taskList.scrollToIndex.mockReset()
    taskList.mountCount = 0
    attachmentContent.markdown = '# 父文档\n\n![子图](https://example.com/nested.png)'
    taskStore.taskById = {}
    taskStore.eventLogs = {}
    taskStore.loadTask.mockReset()
    taskStore.markAsRead.mockReset()
  })

  afterEach(() => {
    cleanup()
  })

  it('positions the reused detail view at the end on every A → B → A visit', async () => {
    taskStore.taskById = { 101: createTask(101), 102: createTask(102) }
    taskStore.eventLogs = {
      101: [createComment(101, 1)],
      102: [createComment(102, 2)],
    }

    render(<TaskDetailRoute />)
    await waitFor(() => expect(taskList.scrollToIndex).toHaveBeenCalledTimes(1))

    fireEvent.click(document.querySelector('button:nth-of-type(2)')!)
    await waitFor(() => expect(taskList.scrollToIndex).toHaveBeenCalledTimes(2))

    fireEvent.click(document.querySelector('button:nth-of-type(1)')!)
    await waitFor(() => expect(taskList.scrollToIndex).toHaveBeenCalledTimes(3))

    expect(taskList.mountCount).toBe(1)
    expect(taskList.scrollToIndex).toHaveBeenLastCalledWith({ index: 'LAST', align: 'end' })
  })

  it('positions A again after visiting a task with no display items', async () => {
    taskStore.taskById = { 101: createTask(101), 102: createTask(102) }
    taskStore.eventLogs = {
      101: [createComment(101, 1)],
      102: [],
    }

    render(<TaskDetailRoute />)
    await waitFor(() => expect(taskList.scrollToIndex).toHaveBeenCalledTimes(1))

    fireEvent.click(document.querySelector('button:nth-of-type(2)')!)
    expect(taskList.scrollToIndex).toHaveBeenCalledTimes(1)

    fireEvent.click(document.querySelector('button:nth-of-type(1)')!)
    await waitFor(() => expect(taskList.scrollToIndex).toHaveBeenCalledTimes(2))
  })

  it('waits for the current task event cache instead of a cached description', async () => {
    taskStore.taskById = { 101: createTask(101, 'already cached description') }

    const { rerender } = render(<TaskDetailRoute />)
    expect(taskList.scrollToIndex).not.toHaveBeenCalled()
    expect(screen.queryByText('already cached description')).not.toBeInTheDocument()

    taskStore.eventLogs = {
      101: [createTaskCreated(101, 1, 'event description')],
    }
    rerender(<TaskDetailRoute />)

    await waitFor(() => expect(taskList.scrollToIndex).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: '打开预览' })).toBeInTheDocument()
  })

  it('shows a preview over the task header, agents, and comments while keeping the input mounted', async () => {
    taskStore.taskById = { 101: createTask(101) }
    taskStore.eventLogs = {
      101: [createTaskCreated(101, 1, '![预览图](http://example.com/preview.png)')],
    }

    render(<TaskDetailRoute />)
    fireEvent.click(await screen.findByRole('button', { name: '打开预览' }))

    expect(screen.getByTestId('task-header')).toBeInTheDocument()
    const input = screen.getByRole('textbox', { name: '评论输入' })
    input.focus()
    fireEvent.change(input, { target: { value: '边看边回复' } })
    expect(input).toHaveFocus()
    expect(input).toHaveValue('边看边回复')
    expect(screen.getByRole('img', { name: '预览图' })).toHaveAttribute(
      'src',
      'http://example.com/preview.png',
    )
    const hiddenTaskRegion = screen.getByTestId('task-header').closest('[aria-hidden="true"]')
    expect(hiddenTaskRegion).not.toBeNull()
    expect(hiddenTaskRegion).toContainElement(screen.getByTestId('agent-row'))
    expect(hiddenTaskRegion).not.toContainElement(input)
  })

  it('keeps the parent attachment mounted when a nested resource opens and returns one layer', async () => {
    taskStore.taskById = { 101: createTask(101) }
    taskStore.eventLogs = {
      101: [createTaskCreated(101, 1, '[文档](mention://attachment/1.md)')],
    }

    render(<TaskDetailRoute />)
    fireEvent.click(await screen.findByRole('button', { name: '打开预览' }))

    const parentHeading = await screen.findByRole('heading', { name: '父文档' })
    const parentScroller = parentHeading.parentElement
    expect(parentScroller).not.toBeNull()
    parentScroller!.scrollTop = 87

    fireEvent.click(screen.getByRole('button', { name: '子图' }))

    expect(screen.getAllByLabelText('附件预览')).toHaveLength(2)
    expect(parentHeading).toBeInTheDocument()
    expect(parentHeading.closest('section')).toHaveAttribute('aria-hidden', 'true')
    expect(screen.getByRole('img', { name: '子图' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '返回上一层' }))

    expect(screen.getAllByLabelText('附件预览')).toHaveLength(1)
    expect(parentHeading).toBeInTheDocument()
    expect(parentHeading.closest('section')).not.toHaveAttribute('aria-hidden')
    expect(parentScroller).toHaveProperty('scrollTop', 87)
    expect(screen.getByRole('button', { name: '关闭预览' })).toBeInTheDocument()
  })

  it('navigates images inside a Markdown attachment within the attachment gallery', async () => {
    attachmentContent.markdown =
      '# 父文档\n\n![第一张](https://example.com/first.png)\n\n![第二张](https://example.com/second.png)'
    taskStore.taskById = { 101: createTask(101) }
    taskStore.eventLogs = {
      101: [createTaskCreated(101, 1, '[文档](mention://attachment/1.md)')],
    }

    render(<TaskDetailRoute />)
    fireEvent.click(await screen.findByRole('button', { name: '打开预览' }))
    await screen.findByRole('heading', { name: '父文档' })

    fireEvent.click(screen.getByRole('button', { name: '第一张' }))
    expect(screen.getByRole('img', { name: '第一张' })).toBeInTheDocument()
    expect(screen.getByText('1/2')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '下一张图片' }))
    expect(screen.getByRole('img', { name: '第二张' })).toBeInTheDocument()
    expect(screen.getByText('2/2')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '下一张图片' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: '返回上一层' }))
    expect(screen.getByRole('heading', { name: '父文档' })).toBeInTheDocument()
  })

  it('does not show image navigation for a single image inside a Markdown attachment', async () => {
    attachmentContent.markdown = '# 父文档\n\n![唯一图](https://example.com/only.png)'
    taskStore.taskById = { 101: createTask(101) }
    taskStore.eventLogs = {
      101: [createTaskCreated(101, 1, '[文档](mention://attachment/1.md)')],
    }

    render(<TaskDetailRoute />)
    fireEvent.click(await screen.findByRole('button', { name: '打开预览' }))
    await screen.findByRole('heading', { name: '父文档' })

    fireEvent.click(screen.getByRole('button', { name: '唯一图' }))
    expect(screen.getByRole('img', { name: '唯一图' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '上一张图片' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '下一张图片' })).not.toBeInTheDocument()
    expect(screen.queryByText('1/1')).not.toBeInTheDocument()
  })

  it('uses Escape to return from a nested resource to its parent attachment', async () => {
    taskStore.taskById = { 101: createTask(101) }
    taskStore.eventLogs = {
      101: [createTaskCreated(101, 1, '[文档](mention://attachment/1.md)')],
    }

    render(<TaskDetailRoute />)
    fireEvent.click(await screen.findByRole('button', { name: '打开预览' }))
    const parentHeading = await screen.findByRole('heading', { name: '父文档' })
    fireEvent.click(screen.getByRole('button', { name: '子图' }))

    fireEvent.keyDown(window, { key: 'Escape' })

    expect(screen.getAllByLabelText('附件预览')).toHaveLength(1)
    expect(parentHeading.closest('section')).not.toHaveAttribute('aria-hidden')
    expect(screen.getByRole('button', { name: '关闭预览' })).toBeInTheDocument()
  })

  it('keeps workflow action image previews inline and the task input interactive', async () => {
    taskStore.taskById = { 101: createTask(101) }
    taskStore.eventLogs = { 101: [createWorkflowActionWithImage(101, 1)] }

    render(<TaskDetailRoute />)
    fireEvent.click(await screen.findByRole('button', { name: '打开预览' }))

    expect(screen.getByLabelText('附件预览')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    const input = screen.getByRole('textbox', { name: '评论输入' })
    input.focus()
    fireEvent.change(input, { target: { value: '边看成果边回复' } })
    expect(input).toHaveFocus()
    expect(input).toHaveValue('边看成果边回复')
  })

  it('navigates across images from different task timeline items', async () => {
    taskStore.taskById = { 101: createTask(101) }
    taskStore.eventLogs = {
      101: [
        createTaskCreated(101, 1, '![第一张](http://example.com/first.png)'),
        {
          id: 2,
          taskId: 101,
          type: 'comment',
          authorId: 'example',
          authorType: 'agent',
          createdAt: 2,
          content: '![第二张](http://example.com/second.png)',
        },
      ],
    }

    render(<TaskDetailRoute />)
    fireEvent.click((await screen.findAllByRole('button', { name: '打开预览' }))[0])

    expect(screen.getByRole('img', { name: '第一张' })).toBeInTheDocument()
    expect(screen.getByText('1/2')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '下一张图片' }))
    expect(screen.getByRole('img', { name: '第二张' })).toBeInTheDocument()
    expect(screen.getByText('2/2')).toBeInTheDocument()
  })

  it('discards a preview when navigating to another task and does not restore it on return', async () => {
    taskStore.taskById = { 101: createTask(101), 102: createTask(102) }
    taskStore.eventLogs = {
      101: [createTaskCreated(101, 1, '![预览图](http://example.com/preview.png)')],
      102: [],
    }

    render(<TaskDetailRoute />)
    fireEvent.click(await screen.findByRole('button', { name: '打开预览' }))
    expect(screen.getByRole('img', { name: '预览图' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'B' }))
    await waitFor(() =>
      expect(screen.queryByRole('img', { name: '预览图' })).not.toBeInTheDocument(),
    )

    fireEvent.click(screen.getByRole('button', { name: 'A' }))
    expect(screen.queryByRole('img', { name: '预览图' })).not.toBeInTheDocument()
  })

  it('does not reposition the reader when a later event arrives in the same task', async () => {
    taskStore.taskById = { 101: createTask(101) }
    taskStore.eventLogs = { 101: [createComment(101, 1)] }

    const { rerender } = render(<TaskDetailRoute />)
    await waitFor(() => expect(taskList.scrollToIndex).toHaveBeenCalledTimes(1))

    taskStore.eventLogs = { 101: [createComment(101, 1), createComment(101, 2)] }
    rerender(<TaskDetailRoute />)

    await waitFor(() => expect(taskList.scrollToIndex).toHaveBeenCalledTimes(1))
  })
})
