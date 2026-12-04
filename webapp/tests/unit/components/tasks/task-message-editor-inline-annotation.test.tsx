/**
 * 图片标注前置节点：预览入口插入 ready 节点、截图入口插入 pending 节点。
 * 重点验证 ready 节点带 src（否则发送时会被序列化静默丢掉）以及追加到末尾。
 */
import { act, render, screen, waitFor } from '@testing-library/react'
import { useRef, useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import {
  TaskMessageEditor,
  type TaskMessageEditorRef,
} from '@/components/tasks/task-message-editor.js'
import type { TaskDraftAttachment } from '@/services/task-draft-store.js'

const mocks = vi.hoisted(() => ({ upload: vi.fn() }))

vi.mock('sonner', () => ({ toast: { error: vi.fn(), info: vi.fn() } }))
vi.mock('@/components/picker-modal.js', () => ({ PickerModal: () => null }))
vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    attachment: { upload: mocks.upload },
    credential: { list: () => Promise.resolve([]) },
    repo: { list: () => Promise.resolve([]) },
  }),
}))

function Harness({ initial = '' }: { initial?: string }) {
  const ref = useRef<TaskMessageEditorRef>(null)
  const [text, setText] = useState(initial)
  const [attachments] = useState<TaskDraftAttachment[]>([])
  return (
    <div>
      <TaskMessageEditor
        ref={ref}
        inlineAttachments
        taskId={1}
        text={text}
        onTextChange={setText}
        attachments={attachments}
        onAttachmentsChange={() => undefined}
      />
      <button
        type="button"
        onClick={() => ref.current?.insertReadyImage('mention://attachment/1.png', 'a.png')}
      >
        insert-ready
      </button>
      <button
        type="button"
        onClick={() =>
          ref.current?.insertPendingImage(new File(['x'], 'shot.png', { type: 'image/png' }))
        }
      >
        insert-pending
      </button>
      <pre data-testid="text">{text}</pre>
    </div>
  )
}

describe('图片标注前置节点', () => {
  it('预览入口插入的 ready 节点带 src，并按末尾追加', async () => {
    render(<Harness initial={'第一段\n\n第二段'} />)
    act(() => screen.getByRole('button', { name: 'insert-ready' }).click())
    // ready 节点只有带 src 才会被序列化；没有 src 的话这条 markdown 不会出现。
    await waitFor(() =>
      expect(screen.getByTestId('text').textContent).toContain(
        '![a.png](mention://attachment/1.png)',
      ),
    )
    const markdown = screen.getByTestId('text').textContent ?? ''
    expect(markdown.indexOf('第二段')).toBeLessThan(markdown.indexOf('![a.png]'))
    expect(mocks.upload).not.toHaveBeenCalled()
  })

  it('截图入口只插 pending 节点，不发起上传', async () => {
    const view = render(<Harness />)
    act(() => screen.getByRole('button', { name: 'insert-pending' }).click())
    await waitFor(() =>
      expect(view.container.querySelector('img[alt="shot.png"]')).toBeInTheDocument(),
    )
    expect(mocks.upload).not.toHaveBeenCalled()
  })
})
