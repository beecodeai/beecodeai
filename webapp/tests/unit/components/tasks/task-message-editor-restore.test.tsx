/**
 * 内联附件：离开页面（编辑器卸载，不刷新）再回来，上传中的占位要按原位置插回。
 *
 * 用真实 TipTap 编辑器 + 挡住上传请求，覆盖「登记表跨挂载保留条目」这条关键路径。
 */
import { act, fireEvent, render, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetInlineUploadsForTest } from '@/components/tasks/inline-attachment-upload-store.js'
import { TaskMessageEditor } from '@/components/tasks/task-message-editor.js'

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

function Harness({
  text,
  onText,
  cacheKey,
}: {
  text: string
  onText: (value: string) => void
  cacheKey: string
}) {
  const [value, setValue] = useState(text)
  return (
    <TaskMessageEditor
      taskId={1}
      text={value}
      onTextChange={(next) => {
        setValue(next)
        onText(next)
      }}
      persistUploads
      uploadCacheKey={cacheKey}
    />
  )
}

describe('内联附件：离开页面再回来', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetInlineUploadsForTest()
  })

  it('上传中的占位按原位置插回，正文里的前后文字不变', async () => {
    // 上传一直挂着：制造「上传中」的占位
    upload.mockReturnValue(new Promise(() => undefined))
    const onText = vi.fn()
    const { unmount } = render(<Harness text="AAA " onText={onText} cacheKey="comment:test:1" />)

    const editor = document.querySelector('.mention-editor-content') as HTMLElement
    await act(async () => {
      editor.focus()
      chooseImage(new File(['x'], 'between.png', { type: 'image/png' }))
    })
    await waitFor(() => expect(document.querySelector('[aria-label="上传中"]')).toBeTruthy())
    const textWithPlaceholder = await waitFor(() => {
      const last = String(onText.mock.calls.at(-1)?.[0] ?? '')
      if (!last.trim()) throw new Error('正文还没同步')
      return last
    })

    // 离开：编辑器卸载，登记表保留条目
    unmount()

    // 回来：正文还是同一段，占位要补回原位置
    render(<Harness text={textWithPlaceholder} onText={onText} cacheKey="comment:test:1" />)
    await waitFor(() =>
      expect(document.querySelectorAll('.inline-attachment.is-uploading').length).toBe(1),
    )
    const paragraphText = document.querySelector('.mention-editor-content')?.textContent ?? ''
    expect(paragraphText.trim()).toBe(textWithPlaceholder.trim())
  })
})
