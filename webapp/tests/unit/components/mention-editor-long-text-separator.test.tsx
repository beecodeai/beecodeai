import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useRef, useState } from 'react'
import { describe, expect, it } from 'vitest'
import { MentionEditor, type MentionEditorRef } from '@/components/mention-editor.js'
import type { InlineAttachmentRuntime } from '@/components/tasks/inline-attachment-extensions.js'

const runtime: InlineAttachmentRuntime = {
  actions: {
    current: {
      onPreview: () => undefined,
      onRemoved: () => undefined,
      isLiveUpload: () => false,
    },
  },
}

function Harness() {
  const ref = useRef<MentionEditorRef>(null)
  const [text, setText] = useState('第一行标题')
  return (
    <div>
      <MentionEditor
        ref={ref}
        content="第一行标题"
        onChange={setText}
        inlineAttachments={runtime}
      />
      <button
        type="button"
        onClick={() => {
          ref.current?.focus()
          ref.current?.ensureLongTextPasteSeparator()
          ref.current?.insertAttachmentPlaceholders(
            [
              {
                key: 'long',
                name: '粘贴文档标题',
                type: 'file',
                status: 'ready',
                src: 'mention://attachment/1.md',
              },
            ],
            { focus: false },
          )
        }}
      >
        paste
      </button>
      <pre data-testid="text">{text}</pre>
    </div>
  )
}

describe('长文本粘贴前的分段', () => {
  it('光标前有正文时另起一段，链接独立成行', async () => {
    render(<Harness />)
    const editor = document.querySelector('.ProseMirror') as HTMLElement
    editor.focus()
    const paragraph = editor.querySelector('p')!
    const range = document.createRange()
    range.setStart(paragraph.firstChild!, paragraph.firstChild!.textContent!.length)
    range.collapse(true)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    fireEvent.click(screen.getByRole('button', { name: 'paste' }))
    await waitFor(() =>
      expect(screen.getByTestId('text').textContent?.trimEnd()).toBe(
        '第一行标题\n\n[粘贴文档标题](mention://attachment/1.md)',
      ),
    )
  })
})
