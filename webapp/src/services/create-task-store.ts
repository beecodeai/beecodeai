import { create } from 'zustand'

/** 创建任务层的打开状态；草稿在 services/create-task-draft-store。 */
export const useCreateTaskStore = create<{
  open: boolean
  openCreateTask: () => void
  closeCreateTask: () => void
}>((set) => ({
  open: false,
  openCreateTask: () => set({ open: true }),
  closeCreateTask: () => set({ open: false }),
}))
