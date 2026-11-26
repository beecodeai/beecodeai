/**
 * MentionEditor.appendWorkfileRef：大文件传完后追加到文档末尾。
 */
import { fireEvent, render, screen } from '@testing-library/react'
import { useRef } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { MentionEditor, type MentionEditorRef } from '@/components/mention-editor.js'
import type { InlineAttachmentRuntime } from '@/components/tasks/inline-attachment-extensions.js'

const REF = 'mention://workfile/12/345.gz'
const LINK = '[备份.tar.gz](mention://workfile/12/345.gz)'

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

function Harness({ content, onText }: { content: string; onText: (value: string) => void }) {
  const ref = useRef<MentionEditorRef>(null)
  return (
    <div>
      <MentionEditor ref={ref} content={content} onChange={onText} inlineAttachments={runtime} />
      <button type="button" onClick={() => ref.current?.appendWorkfileRef(REF, '备份.tar.gz')}>
        append
      </button>
    </div>
  )
}

describe('MentionEditor.appendWorkfileRef', () => {
  it('已有文字时追加到最后，不会插到光标中间', () => {
    const onText = vi.fn()
    render(<Harness content="先解压" onText={onText} />)

    fireEvent.click(screen.getByRole('button', { name: 'append' }))

    expect(onText.mock.calls.at(-1)?.[0]).toBe(`先解压 ${LINK}`)
  })

  it('空文档也能插进去', () => {
    const onText = vi.fn()
    render(<Harness content="" onText={onText} />)

    fireEvent.click(screen.getByRole('button', { name: 'append' }))

    expect(onText.mock.calls.at(-1)?.[0]).toBe(LINK)
  })
})
