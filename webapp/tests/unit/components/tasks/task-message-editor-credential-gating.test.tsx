import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import {
  TaskMessageEditor,
  type TaskMessageEditorProps,
} from '@/components/tasks/task-message-editor.js'

vi.mock('@/components/mention-editor.js', () => ({ MentionEditor: () => <div /> }))
vi.mock('@/components/picker-modal.js', () => ({ PickerModal: () => null }))
vi.mock('@/app/app-controller.js', () => ({ useOptionalAppRuntime: () => ({ user: { id: 1 } }) }))
vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    credential: { list: () => Promise.resolve([]) },
    repo: { list: () => Promise.resolve([]) },
    attachment: { upload: vi.fn() },
  }),
}))

function renderEditor(allowedCategories?: TaskMessageEditorProps['allowedCategories']) {
  return render(
    <TaskMessageEditor
      text=""
      onTextChange={() => undefined}
      attachments={[]}
      onAttachmentsChange={() => undefined}
      allowedCategories={allowedCategories}
    />,
  )
}

describe('TaskMessageEditor credential button gating', () => {
  it('hides the credential button when credential is not an allowed category', () => {
    renderEditor(['repo'])
    expect(screen.queryByTitle('引用凭证')).toBeNull()
  })

  it('shows the credential button when allowed or when categories are unrestricted', () => {
    const { unmount } = renderEditor(['agent', 'credential', 'repo', 'user'])
    expect(screen.getByTitle('引用凭证')).toBeTruthy()
    unmount()
    renderEditor(undefined)
    expect(screen.getByTitle('引用凭证')).toBeTruthy()
  })
})
