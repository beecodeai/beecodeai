import { act, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskMessageEditor } from '@/components/tasks/task-message-editor.js'
import type { TaskDraftAttachment } from '@/services/task-draft-store.js'

const mocks = vi.hoisted(() => ({
  focus: vi.fn(),
  insertCredential: vi.fn(),
  insertRepo: vi.fn(),
}))

vi.mock('@/components/mention-editor.js', async () => {
  const React = await import('react')
  const MentionEditor = React.forwardRef(function MockMentionEditor(
    _props: Record<string, unknown>,
    ref: React.Ref<unknown>,
  ) {
    React.useImperativeHandle(ref, () => ({
      insertMention: vi.fn(),
      insertCredentialMention: mocks.insertCredential,
      insertRepoMention: mocks.insertRepo,
      insertUserMention: vi.fn(),
      setContent: vi.fn(),
      focus: mocks.focus,
      consumeMentionTrigger: vi.fn(),
      insertAttachmentPlaceholders: vi.fn(),
      updateAttachment: vi.fn(),
    }))
    return <div data-testid="editor" />
  })
  return { MentionEditor }
})

vi.mock('@/components/picker-modal.js', () => ({
  PickerModal: (props: {
    title?: string
    onSelect?: (item: { id: number; label: string }) => void
    onClose?: () => void
  }) => {
    if (props.title !== '引用凭证') return null
    return (
      <button
        type="button"
        data-testid="pick-credential"
        onClick={() => {
          props.onSelect?.({ id: 12, label: 'Alpha' })
          props.onClose?.()
        }}
      />
    )
  },
}))

vi.mock('@/components/repo-picker.js', () => ({
  RepoPicker: (props: { onSelect?: (id: number) => void; onClose?: () => void }) => (
    <button
      type="button"
      data-testid="pick-repo"
      onClick={() => {
        props.onSelect?.(7)
        props.onClose?.()
      }}
    />
  ),
}))

vi.mock('@/components/tasks/use-credential-candidates.js', () => ({
  useCredentialCandidates: () => ({
    items: [],
    groups: [],
    autoIds: [],
    loaded: true,
    error: null,
  }),
}))

vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({ repo: { list: () => Promise.resolve([]) } }),
}))

function stubPointer(kind: 'fine' | 'coarse') {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === `(pointer: ${kind})`,
  }))
}

function Harness(props: { focusAfterInsert?: boolean }) {
  const [text, setText] = useState('')
  const [attachments, setAttachments] = useState<TaskDraftAttachment[]>([])
  return (
    <TaskMessageEditor
      text={text}
      onTextChange={setText}
      attachments={attachments}
      onAttachmentsChange={setAttachments}
      focusAfterInsert={props.focusAfterInsert}
    />
  )
}

describe('TaskMessageEditor 插入引用后的焦点', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.unstubAllGlobals()
  })

  it('桌面端：选凭证 / 代码库后把焦点交还编辑器', async () => {
    stubPointer('fine')
    render(<Harness />)
    await act(async () => {})

    fireEvent.click(screen.getByTestId('pick-credential'))
    expect(mocks.insertCredential).toHaveBeenCalledWith(12, 'Alpha')
    expect(mocks.focus).toHaveBeenCalledOnce()

    fireEvent.click(screen.getByTestId('pick-repo'))
    expect(mocks.insertRepo).toHaveBeenCalledWith(7, '')
    expect(mocks.focus).toHaveBeenCalledTimes(2)
  })

  it('手机端：选凭证 / 代码库后不抢焦点', async () => {
    stubPointer('coarse')
    render(<Harness />)
    await act(async () => {})

    fireEvent.click(screen.getByTestId('pick-credential'))
    fireEvent.click(screen.getByTestId('pick-repo'))

    expect(mocks.insertCredential).toHaveBeenCalledOnce()
    expect(mocks.insertRepo).toHaveBeenCalledOnce()
    expect(mocks.focus).not.toHaveBeenCalled()
  })

  it('创建层（focusAfterInsert）：手机端选完也回焦编辑器', async () => {
    stubPointer('coarse')
    render(<Harness focusAfterInsert />)
    await act(async () => {})

    fireEvent.click(screen.getByTestId('pick-credential'))
    fireEvent.click(screen.getByTestId('pick-repo'))

    // 创建是一次写作：选完引用回到输入区继续写，不再区分触摸设备
    expect(mocks.focus).toHaveBeenCalledTimes(2)
  })
})
