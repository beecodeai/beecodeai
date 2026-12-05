import { beforeEach, describe, expect, it } from 'vitest'
import { type CreateTaskPrefill, useCreateTaskStore } from '@/services/create-task-store'

const prefill: CreateTaskPrefill = {
  text: '分享的文字',
  files: [new File(['x'], '截图.png', { type: 'image/png' })],
  skippedFileNames: ['recording.mp4'],
  onCreated: () => {},
}

describe('create-task store：分享预填', () => {
  beforeEach(() => {
    useCreateTaskStore.setState({ open: false, prefill: null })
  })

  it('带预填打开创建层，取走一次后清空，重开不重复追加', () => {
    useCreateTaskStore.getState().openCreateTaskWithPrefill(prefill)
    expect(useCreateTaskStore.getState().open).toBe(true)
    expect(useCreateTaskStore.getState().consumePrefill()).toBe(prefill)
    expect(useCreateTaskStore.getState().consumePrefill()).toBeNull()
  })

  it('普通打开不带预填，也不会消费到上一次的分享内容', () => {
    useCreateTaskStore.getState().openCreateTaskWithPrefill(prefill)
    useCreateTaskStore.getState().closeCreateTask()
    useCreateTaskStore.getState().openCreateTask()
    expect(useCreateTaskStore.getState().open).toBe(true)
    expect(useCreateTaskStore.getState().consumePrefill()).toBeNull()
  })

  it('关闭创建层丢掉还没消费的预填', () => {
    useCreateTaskStore.getState().openCreateTaskWithPrefill(prefill)
    useCreateTaskStore.getState().closeCreateTask()
    expect(useCreateTaskStore.getState().consumePrefill()).toBeNull()
  })
})
