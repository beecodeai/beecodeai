/**
 * 内联附件的撤销 / 重做与对账。
 *
 * 覆盖审查提出的两个坑：
 * 1. 状态更新不能进撤销栈，否则撤销会把已传完的图翻回「上传中」；
 * 2. 撤销删节点会清掉 File，重做回来的失败项点「重试」必须给明确结果（提示后删掉），
 *    不能点了没反应。
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskMessageEditor } from '@/components/tasks/task-message-editor.js'
import type { Attachment } from '@/lib/sdk/modules/attachment.js'
import type { TaskDraftAttachment } from '@/services/task-draft-store.js'

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))
vi.mock('@/components/picker-modal.js', () => ({ PickerModal: () => null }))

const upload = vi.fn()
vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    attachment: { upload },
    credential: { list: () => Promise.resolve([]) },
    repo: { list: () => Promise.resolve([]) },
  }),
}))

function uploaded(name: string, id: string): Attachment {
  return {
    id,
    attachmentRef: 'mention://attachment/' + id + '.png',
    filename: name,
    mediaType: 'image/png',
    sizeBytes: 3,
    createdAt: 1,
  }
}

function chooseImage(file: File) {
  const input = [...document.querySelectorAll<HTMLInputElement>('input[type="file"]')].find(
    (candidate) => candidate.accept === 'image/*',
  )!
  const list = Object.create(FileList.prototype)
  Object.defineProperty(list, 'length', { value: 1 })
  Object.defineProperty(list, 0, { value: file })
  Object.defineProperty(input, 'files', { value: list, configurable: true })
  fireEvent.change(input)
}

function editorElement(): HTMLElement {
  return document.querySelector('.mention-editor-content') as HTMLElement
}

function Harness({ onText }: { onText: (value: string) => void }) {
  const [text, setText] = useState('')
  const [attachments] = useState<TaskDraftAttachment[]>([])
  return (
    <TaskMessageEditor
      taskId={1}
      text={text}
      onTextChange={(value) => {
        setText(value)
        onText(value)
      }}
      attachments={attachments}
      onAttachmentsChange={() => undefined}
    />
  )
}

async function pressUndo() {
  await act(async () => {
    fireEvent.keyDown(editorElement(), { key: 'z', ctrlKey: true })
  })
}

async function pressRedo() {
  await act(async () => {
    fireEvent.keyDown(editorElement(), { key: 'z', ctrlKey: true, shiftKey: true })
  })
}

describe('内联附件的撤销 / 重做', () => {
  beforeEach(() => vi.clearAllMocks())

  it('上传没完成就撤销：重做回来标成失败，点重试提示文件已不在并删掉', async () => {
    // 让上传一直挂着，制造「上传中」的节点
    upload.mockReturnValue(new Promise(() => undefined))
    const onText = vi.fn()
    render(<Harness onText={onText} />)

    await act(async () => {
      chooseImage(new File(['abc'], 'b.png', { type: 'image/png' }))
    })
    expect(await screen.findByLabelText('上传中')).toBeInTheDocument()

    // 撤销：节点被删，File 跟着清掉
    await pressUndo()
    await waitFor(() => expect(screen.queryByLabelText('上传中')).toBeNull())

    // 重做：节点以「上传中」回来，但对不上上传表 → 插件标成失败（红卡 + 警告三角）
    await pressRedo()
    const failedNode = await screen.findByLabelText('b.png 上传失败，查看详情')
    expect(failedNode).toBeInTheDocument()

    // 文件已经不在：点开详情层给出说明，移除即可清掉，不能点了没反应
    await act(async () => {
      fireEvent.click(failedNode)
    })
    expect(await screen.findByText(/这次上传已经结束/)).toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '移除' }))
    })
    await waitFor(() => expect(screen.queryByLabelText('b.png 上传失败，查看详情')).toBeNull())
  })

  it('传完再撤销重做：回来仍是可用的图，不会卡在上传中', async () => {
    upload.mockResolvedValue(uploaded('c.png', 'att-c'))
    const onText = vi.fn()
    render(<Harness onText={onText} />)

    await act(async () => {
      chooseImage(new File(['abc'], 'c.png', { type: 'image/png' }))
    })
    await waitFor(() => expect(onText).toHaveBeenCalled())

    await pressUndo()
    await waitFor(() => expect(String(onText.mock.calls.at(-1)?.[0] ?? '')).not.toContain('att-c'))

    await pressRedo()
    // 回来的是已就绪的图（能看见、能发送），不是卡住的「上传中」
    await waitFor(() =>
      expect(String(onText.mock.calls.at(-1)?.[0] ?? '')).toContain(
        '![c.png](mention://attachment/att-c.png)',
      ),
    )
    expect(screen.queryByLabelText('上传中')).toBeNull()
  })
})
