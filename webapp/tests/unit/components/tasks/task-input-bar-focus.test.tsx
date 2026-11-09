import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskInputBar } from '@/components/tasks/task-input-bar.js'
import { useTaskDraftStore } from '@/services/task-draft-store.js'

vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    credential: { list: () => new Promise(() => {}) },
    repo: { list: () => new Promise(() => {}) },
  }),
}))

// 只保留 WorkflowSheet 的关闭回调合同，验证 TaskInputBar 的关闭回焦判定。
vi.mock('@/components/tasks/workflow-sheet.js', () => ({
  WorkflowSheet: ({ onAfterClose }: { onAfterClose?: () => void }) => (
    <button type="button" data-testid="workflow-after-close" onClick={() => onAfterClose?.()} />
  ),
}))

const PROPS = {
  taskId: 44450,
  onSend: vi.fn().mockResolvedValue(true),
  onCloseTask: vi.fn(),
  onReopenTask: vi.fn(),
  sending: false,
  isClosed: false,
}

function editorElement(): HTMLElement {
  const element = document.querySelector('.mention-editor-content')
  if (!element) throw new Error('MentionEditor was not rendered')
  return element as HTMLElement
}

function stubPointer(kind: 'fine' | 'coarse') {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === `(pointer: ${kind})`,
  }))
}

function openWorkflowSheet() {
  fireEvent.click(screen.getByRole('button', { name: '流程' }))
}

describe('TaskInputBar 面板关闭回焦', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useTaskDraftStore.setState({ drafts: {} })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('桌面端：流程面板关闭后把焦点交还编辑器，保证 Ctrl/⌘+Enter 可用', async () => {
    stubPointer('fine')
    render(<TaskInputBar {...PROPS} />)

    openWorkflowSheet()
    fireEvent.click(screen.getByTestId('workflow-after-close'))

    await waitFor(() => expect(document.activeElement).toBe(editorElement()))
  })

  it('手机端：选择流程动作没有写入内容，关闭后不回焦', () => {
    stubPointer('coarse')
    render(<TaskInputBar {...PROPS} />)

    openWorkflowSheet()
    fireEvent.click(screen.getByTestId('workflow-after-close'))

    expect(document.activeElement).not.toBe(editorElement())
  })

  it('手机端：从编辑器打开面板、写入内容后回焦，继续输入（@ 成员）', async () => {
    stubPointer('coarse')
    render(<TaskInputBar {...PROPS} />)

    // 新契约：只有打开面板时焦点在编辑器里，关闭后才回焦（否则不抢焦点、不弹键盘）
    editorElement().focus()
    openWorkflowSheet()
    act(() => {
      useTaskDraftStore.getState().setDraft(44450, '补充说明', [])
    })
    fireEvent.click(screen.getByTestId('workflow-after-close'))

    await waitFor(() => expect(document.activeElement).toBe(editorElement()))
  })
})
