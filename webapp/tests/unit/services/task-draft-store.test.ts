import { beforeEach, describe, expect, it } from 'vitest'
import type { TaskDraftAttachment } from '@/services/task-draft-store.js'
import { useTaskDraftStore } from '@/services/task-draft-store.js'

const img1: TaskDraftAttachment = {
  id: 'img-1',
  contentRef: 'mention://attachment/img-1',
  name: 'a.png',
  previewData: 'data:image/png;base64,aaa',
  type: 'image',
  size: 3,
  status: 'ready',
}
const img2: TaskDraftAttachment = {
  id: 'img-2',
  contentRef: 'mention://attachment/img-2',
  name: 'b.jpg',
  previewData: 'data:image/jpeg;base64,bbb',
  type: 'image',
  size: 3,
  status: 'ready',
}
const file1: TaskDraftAttachment = {
  id: 'file-1',
  contentRef: 'mention://attachment/file-1',
  name: 'report.pdf',
  previewData: '',
  type: 'file',
  size: 3,
  status: 'ready',
}

describe('task-draft-store', () => {
  const taskId = 'test-task'

  beforeEach(() => {
    useTaskDraftStore.getState().clearDraft(taskId)
  })

  it('初始状态为空', () => {
    const s = useTaskDraftStore.getState().getDraft(taskId)
    expect(s.text).toBe('')
    expect(s.attachments).toEqual([])
  })

  it('setDraft 写入文本和附件', () => {
    useTaskDraftStore.getState().setDraft(taskId, 'hello', [img1, img2])
    const s = useTaskDraftStore.getState().getDraft(taskId)
    expect(s.text).toBe('hello')
    expect(s.attachments).toHaveLength(2)
    expect(s.attachments[0].name).toBe('a.png')
    expect(s.attachments[0].contentRef).toBe('mention://attachment/img-1')
  })

  it('setDraft 覆盖写入', () => {
    useTaskDraftStore.getState().setDraft(taskId, 'first', [img1])
    useTaskDraftStore.getState().setDraft(taskId, 'second', [img2])
    const s = useTaskDraftStore.getState().getDraft(taskId)
    expect(s.text).toBe('second')
    expect(s.attachments).toHaveLength(1)
    expect(s.attachments[0].contentRef).toBe('mention://attachment/img-2')
  })

  it('clearDraft 删除 key 而非重置空值', () => {
    useTaskDraftStore.getState().setDraft(taskId, 'hello', [img1])
    expect(taskId in useTaskDraftStore.getState().drafts).toBe(true)
    useTaskDraftStore.getState().clearDraft(taskId)
    // key 从 drafts 对象中删除，防止无限膨胀
    expect(taskId in useTaskDraftStore.getState().drafts).toBe(false)
  })

  it('clearDraft 空值不抛错（幂等）', () => {
    // clearDraft 对不存在的 taskId 直接返回原 state
    expect(() => useTaskDraftStore.getState().clearDraft('nonexistent')).not.toThrow()
  })

  it('clearDraft 清空所有内容', () => {
    useTaskDraftStore.getState().setDraft(taskId, 'hello', [img1])
    useTaskDraftStore.getState().clearDraft(taskId)
    const s = useTaskDraftStore.getState().getDraft(taskId)
    expect(s.text).toBe('')
    expect(s.attachments).toEqual([])
  })

  it('只更新文本不丢附件', () => {
    useTaskDraftStore.getState().setDraft(taskId, '', [img1])
    const currentAttachments = useTaskDraftStore.getState().getDraft(taskId).attachments
    useTaskDraftStore.getState().setDraft(taskId, 'typed', currentAttachments)
    const s = useTaskDraftStore.getState().getDraft(taskId)
    expect(s.text).toBe('typed')
    expect(s.attachments).toHaveLength(1)
    expect(s.attachments[0].contentRef).toBe('mention://attachment/img-1')
  })

  it('只更新附件不丢文本', () => {
    useTaskDraftStore.getState().setDraft(taskId, 'hello', [])
    const currentText = useTaskDraftStore.getState().getDraft(taskId).text
    useTaskDraftStore.getState().setDraft(taskId, currentText, [img1, img2])
    const s = useTaskDraftStore.getState().getDraft(taskId)
    expect(s.text).toBe('hello')
    expect(s.attachments).toHaveLength(2)
  })

  it('不同 taskId 互不影响', () => {
    useTaskDraftStore.getState().setDraft('task-a', 'text-a', [img1])
    useTaskDraftStore.getState().setDraft('task-b', 'text-b', [img2])
    const a = useTaskDraftStore.getState().getDraft('task-a')
    const b = useTaskDraftStore.getState().getDraft('task-b')
    expect(a.text).toBe('text-a')
    expect(a.attachments[0].contentRef).toBe('mention://attachment/img-1')
    expect(b.text).toBe('text-b')
    expect(b.attachments[0].contentRef).toBe('mention://attachment/img-2')
  })

  it('支持 file 类型附件（previewData 为空，type 为 file）', () => {
    useTaskDraftStore.getState().setDraft(taskId, 'task with file', [file1])
    const s = useTaskDraftStore.getState().getDraft(taskId)
    expect(s.attachments).toHaveLength(1)
    expect(s.attachments[0].type).toBe('file')
    expect(s.attachments[0].previewData).toBe('')
    expect(s.attachments[0].name).toBe('report.pdf')
    expect(s.attachments[0].contentRef).toBe('mention://attachment/file-1')
  })

  it('混合 image 和 file 类型附件', () => {
    useTaskDraftStore.getState().setDraft(taskId, 'mixed', [img1, file1])
    const s = useTaskDraftStore.getState().getDraft(taskId)
    expect(s.attachments).toHaveLength(2)
    expect(s.attachments[0].type).toBe('image')
    expect(s.attachments[1].type).toBe('file')
  })
})
