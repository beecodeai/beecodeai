import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskMessageEditor } from '@/components/tasks/task-message-editor.js'
import type { TaskDraftAttachment } from '@/services/task-draft-store.js'
import { MAX_CREDENTIAL_FILE_BYTES } from '@/utils/credential-files.js'

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))
vi.mock('@/components/mention-editor.js', () => ({
  MentionEditor: () => <div />,
}))
vi.mock('@/components/picker-modal.js', () => ({
  PickerModal: ({ visible, items, groups, onSelect, secondaryTab }: any) => {
    const list = items ?? groups?.flatMap((group: any) => group.items) ?? []
    return visible ? (
      <div>
        {list.map((item: any) => (
          <button key={item.id} type="button" onClick={() => onSelect(item)}>
            {item.label}
          </button>
        ))}
        {secondaryTab?.content}
      </div>
    ) : null
  },
}))

const upload = vi.fn()
vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    attachment: { upload },
    credential: { list: () => Promise.resolve([]) },
    repo: { list: () => Promise.resolve([]) },
  }),
}))

describe('TaskMessageEditor canonical Attachment upload', () => {
  const attachmentsChanged = vi.fn()

  beforeEach(() => vi.clearAllMocks())

  function renderEditor(
    taskId?: string,
    onUploadingChange?: (blocked: boolean) => void,
    allowTemporaryCredentials = false,
  ) {
    function Harness() {
      const [attachments, setAttachments] = useState<TaskDraftAttachment[]>([])
      return (
        <TaskMessageEditor
          taskId={taskId}
          text=""
          onTextChange={() => undefined}
          attachments={attachments}
          onAttachmentsChange={(next) => {
            attachmentsChanged(next)
            setAttachments(next)
          }}
          onUploadingChange={onUploadingChange}
          allowTemporaryCredentials={allowTemporaryCredentials}
        />
      )
    }
    return render(<Harness />)
  }

  it('native screenshot entry still calls its handler and is disabled while annotating', () => {
    const onScreenshot = vi.fn()
    const baseProps = {
      taskId: 1,
      text: '',
      onTextChange: () => undefined,
      attachments: [],
      onAttachmentsChange: () => undefined,
    }
    const { rerender } = render(<TaskMessageEditor {...baseProps} onScreenshot={onScreenshot} />)

    fireEvent.click(screen.getByTitle('图片标注'))
    expect(onScreenshot).toHaveBeenCalledOnce()

    rerender(<TaskMessageEditor {...baseProps} annotating onScreenshot={onScreenshot} />)
    expect(screen.getByTitle('图片标注')).toBeDisabled()
  })

  it('renders the temporary credential form inside the credential picker', () => {
    renderEditor('task-1', undefined, true)
    fireEvent.click(screen.getByTitle('引用凭证'))
    expect(screen.getByRole('button', { name: /选择文件/ })).toBeInTheDocument()
    expect(screen.getByLabelText('粘贴内容')).toBeInTheDocument()
  })

  it('stages a temporary credential file from the credential picker without uploading it', async () => {
    const file = new File(['secret'], 'account.env', { type: 'text/plain' })
    renderEditor('task-1', undefined, true)

    fireEvent.click(screen.getByTitle('引用凭证'))
    fireEvent.click(screen.getByRole('button', { name: /选择文件/ }))
    const input = document.querySelector<HTMLInputElement>(
      'input[data-testid="temporary-credential-input"]',
    )!
    const list = Object.create(FileList.prototype)
    Object.defineProperty(list, 'length', { value: 1 })
    Object.defineProperty(list, 0, { value: file })
    Object.defineProperty(input, 'files', { value: list, configurable: true })
    fireEvent.change(input)

    expect(upload).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(attachmentsChanged).toHaveBeenCalledWith([
        expect.objectContaining({
          name: 'account.env',
          status: 'staged-temporary-credential',
          file,
        }),
      ]),
    )
    expect(screen.getByRole('img', { name: '临时凭证' })).toBeInTheDocument()
  })

  it('stages a pasted temporary credential with fixed name and raw text', async () => {
    renderEditor('task-1', undefined, true)

    fireEvent.click(screen.getByTitle('引用凭证'))
    fireEvent.change(screen.getByLabelText('粘贴内容'), {
      target: { value: '  ghp_xxx\n' },
    })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))

    expect(upload).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(attachmentsChanged).toHaveBeenCalledWith([
        expect.objectContaining({
          name: '临时凭证.txt',
          status: 'staged-temporary-credential',
          text: '  ghp_xxx\n',
        }),
      ]),
    )
    expect(screen.getByText('临时凭证.txt')).toBeInTheDocument()
  })

  it('disables paste confirm when content is empty or whitespace', async () => {
    renderEditor('task-1', undefined, true)

    fireEvent.click(screen.getByTitle('引用凭证'))

    expect(screen.getByRole('button', { name: '添加' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText('粘贴内容'), { target: { value: '   \n' } })
    expect(screen.getByRole('button', { name: '添加' })).toBeDisabled()
    expect(attachmentsChanged).not.toHaveBeenCalled()
  })

  it('blocks oversized paste with inline alert and keeps it unstaged', async () => {
    renderEditor('task-1', undefined, true)

    fireEvent.click(screen.getByTitle('引用凭证'))

    const oversized = 'x'.repeat(MAX_CREDENTIAL_FILE_BYTES + 1)
    fireEvent.change(screen.getByLabelText('粘贴内容'), { target: { value: oversized } })

    expect(screen.getByRole('alert')).toHaveTextContent('内容超过 100 KiB 上限')
    expect(screen.getByRole('button', { name: '添加' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    expect(attachmentsChanged).not.toHaveBeenCalled()
  })

  it('does not offer temporary credentials before the Task exists', () => {
    renderEditor(undefined, undefined, false, true)

    fireEvent.click(screen.getByTitle('引用凭证'))

    expect(screen.queryByRole('button', { name: /选择文件/ })).not.toBeInTheDocument()
  })

  it('does not offer temporary credentials outside the Task detail composer', () => {
    renderEditor('task-1')

    fireEvent.click(screen.getByTitle('引用凭证'))

    expect(screen.queryByRole('button', { name: /选择文件/ })).not.toBeInTheDocument()
  })
})
