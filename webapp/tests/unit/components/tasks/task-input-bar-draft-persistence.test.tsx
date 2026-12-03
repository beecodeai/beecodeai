import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskInputBar } from '@/components/tasks/task-input-bar.js'
import { getAccountScope } from '@/services/account-scope.js'
import { getTaskDraftStore, resetTaskDraftStoresForTest } from '@/services/task-draft-store.js'

const runtimeState = vi.hoisted(() => ({ user: { id: 42 } as { id: number } | null }))
const userId = 42
const scope = getAccountScope(userId)
const key = `beecodeai:taskDrafts:${scope}`

vi.mock('@/app/app-controller', () => ({
  useOptionalAppRuntime: () => (runtimeState.user ? { user: runtimeState.user } : null),
}))

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))

vi.mock('@/components/tasks/task-message-editor.js', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require('react')
  const MockTaskMessageEditor = React.forwardRef(function MockTaskMessageEditor(
    {
      text,
      onTextChange,
      placeholder,
      disabled,
      children,
      belowAttachments,
    }: {
      text?: string
      onTextChange?: (value: string) => void
      placeholder?: string
      disabled?: boolean
      children?: unknown
      belowAttachments?: unknown
    },
    ref: unknown,
  ) {
    React.useImperativeHandle(ref, () => ({
      insertMention: () => {},
      insertUserMention: () => {},
      consumeMentionTrigger: () => {},
      focus: () => {},
    }))
    return React.createElement(
      'div',
      null,
      React.createElement('textarea', {
        'data-testid': 'task-draft-editor',
        value: text ?? '',
        placeholder,
        disabled,
        onChange: (event: { target: { value: string } }) => onTextChange?.(event.target.value),
      }),
      belowAttachments,
      children,
    )
  })
  return { TaskMessageEditor: MockTaskMessageEditor, clearUploadCache: () => {} }
})

vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    credential: { list: () => Promise.resolve([]) },
    repo: { list: () => Promise.resolve([]) },
  }),
}))

const PROPS = {
  taskId: 1,
  onSend: vi.fn().mockResolvedValue(true),
  onCloseTask: vi.fn(),
  onReopenTask: vi.fn(),
  sending: false,
  isClosed: false,
}

function storedDraft(taskId: number): unknown {
  const raw = localStorage.getItem(key)
  if (!raw) return undefined
  const value = JSON.parse(raw) as { state: { drafts: Record<string, unknown> } }
  return value.state.drafts[String(taskId)]
}

describe('TaskInputBar 草稿持久化', () => {
  beforeEach(() => {
    localStorage.clear()
    resetTaskDraftStoresForTest()
    runtimeState.user = { id: 42 }
    PROPS.onSend.mockClear()
    PROPS.onSend.mockResolvedValue(true)
  })

  it('输入后卸载再挂载，从本地恢复文字', () => {
    const first = render(<TaskInputBar {...PROPS} />)
    fireEvent.change(screen.getByTestId('task-draft-editor'), {
      target: { value: '刷新不丢' },
    })
    expect(storedDraft(1)).toMatchObject({ text: '刷新不丢' })
    first.unmount()
    resetTaskDraftStoresForTest()

    render(<TaskInputBar {...PROPS} />)
    expect(screen.getByTestId('task-draft-editor')).toHaveValue('刷新不丢')
  })

  it('恢复待发送成员操作 chip', () => {
    const store = getTaskDraftStore(scope)
    store.getState().setDraft(1, '请接手', [])
    store.getState().setDraftAgentChanges(1, [{ action: 'assign_agent', agentId: 2 }])
    resetTaskDraftStoresForTest()

    render(<TaskInputBar {...PROPS} agents={[{ id: 2, name: 'Agent B' } as never]} />)
    expect(screen.getByTestId('task-draft-editor')).toHaveValue('请接手')
    expect(screen.getByText('加入 Agent B')).toBeTruthy()
  })

  it('没有 runtime 时走内存 store，不落盘', () => {
    runtimeState.user = null
    render(<TaskInputBar {...PROPS} />)

    fireEvent.change(screen.getByTestId('task-draft-editor'), {
      target: { value: '只在内存里' },
    })
    expect(screen.getByTestId('task-draft-editor')).toHaveValue('只在内存里')
    expect(Object.keys(localStorage).some((name) => name.startsWith('beecodeai:taskDrafts:'))).toBe(
      false,
    )
  })

  it('发送失败保留草稿', async () => {
    PROPS.onSend.mockResolvedValue(false)
    render(<TaskInputBar {...PROPS} />)
    fireEvent.change(screen.getByTestId('task-draft-editor'), {
      target: { value: '发送失败不丢' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送（Ctrl/⌘Enter）' }))
    await waitFor(() => expect(PROPS.onSend).toHaveBeenCalled())
    expect(storedDraft(1)).toMatchObject({ text: '发送失败不丢' })
    expect(screen.getByTestId('task-draft-editor')).toHaveValue('发送失败不丢')
  })

  it('发送成功后清空本地草稿', async () => {
    render(<TaskInputBar {...PROPS} />)
    fireEvent.change(screen.getByTestId('task-draft-editor'), {
      target: { value: '发送后清掉' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送（Ctrl/⌘Enter）' }))
    await waitFor(() => expect(PROPS.onSend).toHaveBeenCalled())
    await waitFor(() => expect(storedDraft(1)).toBeUndefined())
  })
})
