import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetInlineUploadsForTest } from '@/components/tasks/inline-attachment-upload-store.js'
import { TaskInputBar } from '@/components/tasks/task-input-bar.js'
import { useTaskDraftStore } from '@/services/task-draft-store.js'

const mockUpload = vi.fn()

vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    attachment: { upload: mockUpload },
    credential: { list: () => new Promise(() => {}) },
    repo: { list: () => new Promise(() => {}) },
  }),
}))

const OWNER_ID = 7

/** 流程动作只对负责人可用：默认让本轮用户是负责人，快捷键用例与权限无关。 */
const PROPS = {
  taskId: 'shortcut-task',
  onSend: vi.fn().mockResolvedValue(true),
  onCloseTask: vi.fn(),
  onReopenTask: vi.fn(),
  sending: false,
  isClosed: false,
  currentUserId: OWNER_ID,
  task: {
    id: 1,
    repoId: 1,
    teamId: 1,
    title: '任务',
    status: 'open',
    agentIds: [],
    pausedAgentIds: [],
    executorAgentId: null,
    reviewerAgentId: null,
    workflowStage: 'discussing',
    privilegedMode: false,
    lastEventId: 1,
    parentTaskId: null,
    parentTitle: null,
    relatedIds: [],
    createdAt: 1,
    updatedAt: 1,
    closedAt: null,
    isRecurring: false,
    ownerUserId: OWNER_ID,
    createdByUserId: OWNER_ID,
  },
}

function editorElement(): HTMLElement {
  const element = document.querySelector('.mention-editor-content')
  if (!element) throw new Error('MentionEditor was not rendered')
  return element as HTMLElement
}

function pressCtrlEnter(options: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'Enter',
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
    ...options,
  })
  act(() => {
    editorElement().dispatchEvent(event)
  })
  return event
}

async function selectWorkflowAction(label: string): Promise<void> {
  fireEvent.click(screen.getByText('流程'))
  fireEvent.click(await screen.findByText(label))
}

function pasteImage(): void {
  const event = new Event('paste', { bubbles: true, cancelable: true })
  const file = new File(['x'], 'upload.png', { type: 'image/png' })
  Object.defineProperty(event, 'clipboardData', {
    value: {
      items: [{ type: 'image/png', getAsFile: () => file }],
    },
  })
  act(() => {
    document.querySelector('[data-testid="task-message-editor-container"]')!.dispatchEvent(event)
  })
}

describe('TaskInputBar — 真实 TipTap 发送快捷键', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useTaskDraftStore.setState({ drafts: {} })
    // 上传登记表是模块级的：上一个用例的在途 / 失败占位不能漏到下一个用例
    resetInlineUploadsForTest()
  })

  it('Ctrl+Enter 发送时不插入 HardBreak', () => {
    useTaskDraftStore.setState({ drafts: { 'shortcut-task': { text: 'hello', attachments: [] } } })
    let htmlAtSend = ''
    const onSend = vi.fn(() => {
      htmlAtSend = editorElement().innerHTML
      return Promise.resolve(true)
    })
    render(<TaskInputBar {...PROPS} onSend={onSend} />)

    const event = pressCtrlEnter()

    expect(onSend).toHaveBeenCalledWith('hello')
    expect(event.defaultPrevented).toBe(true)
    expect(htmlAtSend).toBe('<p>hello</p>')
  })

  it('空内容时 Ctrl+Enter 静默消费且不插入 HardBreak', () => {
    render(<TaskInputBar {...PROPS} />)

    const event = pressCtrlEnter()

    expect(PROPS.onSend).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(true)
    // 空编辑器只应有 ProseMirror 的 trailingBreak；不得出现用户 HardBreak。
    expect(editorElement().querySelectorAll('br:not(.ProseMirror-trailingBreak)').length).toBe(0)
    expect(editorElement().textContent).toBe('')
  })

  it('发送中时 Ctrl+Enter 静默消费且不插入 HardBreak', () => {
    useTaskDraftStore.setState({ drafts: { 'shortcut-task': { text: 'hello', attachments: [] } } })
    const onSend = vi.fn().mockResolvedValue(true)
    render(<TaskInputBar {...PROPS} onSend={onSend} sending />)

    pressCtrlEnter()

    expect(onSend).not.toHaveBeenCalled()
    expect(editorElement().innerHTML).toBe('<p>hello</p>')
  })

  it('上传中时 Ctrl+Enter 静默消费且不插入 HardBreak', () => {
    useTaskDraftStore.setState({ drafts: { 'shortcut-task': { text: 'hello', attachments: [] } } })
    mockUpload.mockReturnValue(new Promise(() => {}))
    render(<TaskInputBar {...PROPS} />)
    pasteImage()

    pressCtrlEnter()

    expect(PROPS.onSend).not.toHaveBeenCalled()
    // 上传中会先插一个占位节点；Ctrl+Enter 不得插入 HardBreak
    expect(editorElement().querySelectorAll('br:not(.ProseMirror-trailingBreak)').length).toBe(0)
    expect(editorElement().textContent).toContain('hello')
  })

  it('上传中编辑器保持可编辑', () => {
    useTaskDraftStore.setState({ drafts: { 'shortcut-task': { text: '', attachments: [] } } })
    mockUpload.mockReturnValue(new Promise(() => {}))
    render(<TaskInputBar {...PROPS} />)
    pasteImage()

    expect(editorElement().getAttribute('contenteditable')).toBe('true')
  })

  it('IME 组合输入时 Ctrl+Enter 静默消费且不插入 HardBreak', () => {
    useTaskDraftStore.setState({ drafts: { 'shortcut-task': { text: 'hello', attachments: [] } } })
    const onSend = vi.fn().mockResolvedValue(true)
    render(<TaskInputBar {...PROPS} onSend={onSend} />)

    const event = pressCtrlEnter({ isComposing: true })

    expect(onSend).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(true)
    expect(editorElement().innerHTML).toBe('<p>hello</p>')
  })

  it('选中流程操作后空内容 Ctrl+Enter 发送', async () => {
    const onSend = vi.fn().mockResolvedValue(true)
    render(<TaskInputBar {...PROPS} onSend={onSend} />)

    await selectWorkflowAction('批准实施')
    pressCtrlEnter()

    expect(onSend).toHaveBeenCalledWith('', 'confirm')
  })

  it('暂存成员操作后空内容 Ctrl+Enter 发送', () => {
    useTaskDraftStore.setState({
      drafts: {
        'shortcut-task': {
          text: '',
          attachments: [],
          agentChanges: [{ action: 'assign_agent', agentId: 1 }],
        },
      },
    })
    const onSend = vi.fn().mockResolvedValue(true)
    render(<TaskInputBar {...PROPS} onSend={onSend} />)

    pressCtrlEnter()

    expect(onSend).toHaveBeenCalledWith('', undefined, [{ action: 'assign_agent', agentId: 1 }])
  })
})
