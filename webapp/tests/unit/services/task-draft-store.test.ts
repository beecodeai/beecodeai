import { beforeEach, describe, expect, it } from 'vitest'
import type { TaskDraftImage } from '@/services/task-draft-store.js'
import { useTaskDraftStore } from '@/services/task-draft-store.js'

const img1: TaskDraftImage = {
  path: 'task1/aaa.png',
  name: 'a.png',
  previewData: 'data:image/png;base64,aaa',
}
const img2: TaskDraftImage = {
  path: 'task1/bbb.jpg',
  name: 'b.jpg',
  previewData: 'data:image/jpeg;base64,bbb',
}

describe('task-draft-store', () => {
  const taskId = 'test-task'

  beforeEach(() => {
    useTaskDraftStore.getState().clearDraft(taskId)
  })

  it('初始状态为空', () => {
    const s = useTaskDraftStore.getState().getDraft(taskId)
    expect(s.text).toBe('')
    expect(s.images).toEqual([])
  })

  it('setDraft 写入文本和图片', () => {
    useTaskDraftStore.getState().setDraft(taskId, 'hello', [img1, img2])
    const s = useTaskDraftStore.getState().getDraft(taskId)
    expect(s.text).toBe('hello')
    expect(s.images).toHaveLength(2)
    expect(s.images[0].name).toBe('a.png')
    expect(s.images[0].path).toBe('task1/aaa.png')
  })

  it('setDraft 覆盖写入', () => {
    useTaskDraftStore.getState().setDraft(taskId, 'first', [img1])
    useTaskDraftStore.getState().setDraft(taskId, 'second', [img2])
    const s = useTaskDraftStore.getState().getDraft(taskId)
    expect(s.text).toBe('second')
    expect(s.images).toHaveLength(1)
    expect(s.images[0].path).toBe('task1/bbb.jpg')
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
    expect(s.images).toEqual([])
  })

  it('只更新文本不丢图片', () => {
    useTaskDraftStore.getState().setDraft(taskId, '', [img1])
    const currentImages = useTaskDraftStore.getState().getDraft(taskId).images
    useTaskDraftStore.getState().setDraft(taskId, 'typed', currentImages)
    const s = useTaskDraftStore.getState().getDraft(taskId)
    expect(s.text).toBe('typed')
    expect(s.images).toHaveLength(1)
    expect(s.images[0].path).toBe('task1/aaa.png')
  })

  it('只更新图片不丢文本', () => {
    useTaskDraftStore.getState().setDraft(taskId, 'hello', [])
    const currentText = useTaskDraftStore.getState().getDraft(taskId).text
    useTaskDraftStore.getState().setDraft(taskId, currentText, [img1, img2])
    const s = useTaskDraftStore.getState().getDraft(taskId)
    expect(s.text).toBe('hello')
    expect(s.images).toHaveLength(2)
  })

  it('不同 taskId 互不影响', () => {
    useTaskDraftStore.getState().setDraft('task-a', 'text-a', [img1])
    useTaskDraftStore.getState().setDraft('task-b', 'text-b', [img2])
    const a = useTaskDraftStore.getState().getDraft('task-a')
    const b = useTaskDraftStore.getState().getDraft('task-b')
    expect(a.text).toBe('text-a')
    expect(a.images[0].path).toBe('task1/aaa.png')
    expect(b.text).toBe('text-b')
    expect(b.images[0].path).toBe('task1/bbb.jpg')
  })
})
