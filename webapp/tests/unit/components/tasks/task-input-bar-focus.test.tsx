import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskInputBar } from '@/components/tasks/task-input-bar.js'
import { useTaskDraftStore } from '@/services/task-draft-store.js'

vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    credential: { list: () => new Promise(() => {}) },
    repo: { list: () => new Promise(() => {}) },
  }),
}))

// 只保留 WorkflowSheet 的关闭回调合同，验证 TaskInputBar 把它接到了编辑器焦点上。
vi.mock('@/components/tasks/workflow-sheet.js', () => ({
  WorkflowSheet: ({ onAfterClose }: { onAfterClose?: () => void }) => (
    <button type="button" data-testid="workflow-after-close" onClick={() => onAfterClose?.()} />
  ),
}))

const PROPS = {
  taskId: 'focus-task',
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

describe('TaskInputBar 流程面板关闭回焦', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useTaskDraftStore.setState({ drafts: {} })
  })

  it('流程面板关闭时把焦点交还编辑器，保证 Ctrl/⌘+Enter 可用', async () => {
    render(<TaskInputBar {...PROPS} />)

    fireEvent.click(screen.getByTestId('workflow-after-close'))

    await waitFor(() => expect(document.activeElement).toBe(editorElement()))
  })
})
