/**
 * 截图 / 预览图追加到末尾时不能移动当前光标。
 * 直接在真实 MentionEditor 里把选区放在文本中部，再调用 atEnd 插入。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useRef, useState } from 'react'
import { describe, expect, it } from 'vitest'
import { MentionEditor, type MentionEditorRef } from '@/components/mention-editor.js'
import type { InlineAttachmentRuntime } from '@/components/tasks/inline-attachment-extensions.js'

const runtime: InlineAttachmentRuntime = {
  actions: {
    current: {
      onPreview: () => undefined,
      onRetry: () => true,
      onRemoved: () => undefined,
      isLiveUpload: () => false,
    },
  },
}

function Harness() {
  const ref = useRef<MentionEditorRef>(null)
  const [text, setText] = useState('第一段第二段')
  return (
    <div>
      <MentionEditor
        ref={ref}
        content="第一段第二段"
        onChange={setText}
        inlineAttachments={runtime}
      />
      <button
        type="button"
        onClick={() =>
          ref.current?.insertAttachmentPlaceholders(
            [
              {
                key: 'shot',
                name: 'shot.png',
                type: 'image',
                status: 'pending',
                preview: 'data:image/png;base64,x',
              },
            ],
            { focus: false, atEnd: true },
          )
        }
      >
        insert
      </button>
      <button type="button" onClick={() => ref.current?.focus()}>
        focus
      </button>
      <pre data-testid="text">{text}</pre>
    </div>
  )
}

function FileRefHarness() {
  const ref = useRef<MentionEditorRef>(null)
  const [found, setFound] = useState('pending')
  return (
    <div>
      <MentionEditor
        ref={ref}
        content="[同名文件](mention://attachment/1.png)"
        onChange={() => undefined}
        inlineAttachments={runtime}
      />
      <button
        type="button"
        onClick={() =>
          setFound(ref.current?.findAttachmentKeyBySrc('mention://attachment/1.png') ?? 'null')
        }
      >
        find
      </button>
      <pre data-testid="found">{found}</pre>
    </div>
  )
}

describe('末尾追加不移动光标', () => {
  it('只匹配图片节点，不把同引用的文件条当标注节点', async () => {
    render(<FileRefHarness />)
    fireEvent.click(screen.getByRole('button', { name: 'find' }))
    await waitFor(() => expect(screen.getByTestId('found').textContent).toBe('null'))
  })

  it('插入后选区仍在原处，而不是被带到末尾', async () => {
    render(<Harness />)
    const editor = document.querySelector('.ProseMirror') as HTMLElement
    editor.focus()
    const paragraph = editor.querySelector('p')!
    const range = document.createRange()
    range.setStart(paragraph.firstChild!, 2)
    range.collapse(true)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
    await new Promise((resolve) => setTimeout(resolve, 20))

    fireEvent.click(screen.getByRole('button', { name: 'insert' }))
    fireEvent.click(screen.getByRole('button', { name: 'focus' }))

    await waitFor(() => expect(window.getSelection()?.anchorOffset).toBe(2))
  })
})
