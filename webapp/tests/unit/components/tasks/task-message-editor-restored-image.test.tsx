import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { TaskMessageEditor } from '@/components/tasks/task-message-editor.js'
import type { TaskDraftAttachment } from '@/services/task-draft-store.js'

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

const restored: TaskDraftAttachment = {
  id: '1',
  contentRef: 'mention://attachment/1.png',
  name: '恢复的图.png',
  previewData: '',
  type: 'image',
  size: 100,
  status: 'ready',
}
const local: TaskDraftAttachment = {
  id: '2',
  contentRef: 'mention://attachment/2.png',
  name: '本地图.png',
  previewData: 'data:image/png;base64,xxx',
  type: 'image',
  size: 100,
  status: 'ready',
}

describe('TaskMessageEditor 恢复的图片', () => {
  it('没有 previewData 的图片退化为文件瓦片，不渲染空 src 的 img', () => {
    render(
      <TaskMessageEditor
        text=""
        onTextChange={() => undefined}
        attachments={[restored, local]}
        onAttachmentsChange={() => undefined}
        allowedCategories={['repo']}
      />,
    )

    expect(screen.queryByAltText('恢复的图.png')).toBeNull()
    expect(screen.getByAltText('本地图.png')).toBeTruthy()
    expect(screen.getByText(/恢复/)).toBeTruthy()
  })
})
