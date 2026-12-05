import { create } from 'zustand'

/**
 * 分享进「新建任务」时预填进创建任务层的内容。
 *
 * 只有能随任务一起提交的小文件放在 files；超过附件上限的大文件进 skippedFileNames，
 * 用来在创建层提示「这次先不上传」——大文件要落到执行者电脑，创建层还没有任务和执行者。
 */
export interface CreateTaskPrefill {
  /** 追加进创建层输入框的正文（标题也从这里提取）。 */
  text: string
  /** 小于附件上限、可以直接随描述一起提交的文件。 */
  files: File[]
  /** 这次没能带上的大文件名。 */
  skippedFileNames: string[]
  /** 创建成功后回调（分享面板据此清掉 pending share 并关闭自己）。 */
  onCreated?: (taskId: number) => void
}

/** 创建任务层的打开状态；草稿在 services/create-task-draft-store。 */
export const useCreateTaskStore = create<{
  open: boolean
  prefill: CreateTaskPrefill | null
  openCreateTask: () => void
  /** 带着分享预填打开创建层；和 openCreateTask 分开，避免 onClick 把事件对象当预填塞进来。 */
  openCreateTaskWithPrefill: (prefill: CreateTaskPrefill) => void
  closeCreateTask: () => void
  /** 取走并清空预填内容：只消费一次，重开不重复追加。 */
  consumePrefill: () => CreateTaskPrefill | null
}>((set, get) => ({
  open: false,
  prefill: null,
  openCreateTask: () => set({ open: true, prefill: null }),
  openCreateTaskWithPrefill: (prefill) => set({ open: true, prefill }),
  closeCreateTask: () => set({ open: false, prefill: null }),
  consumePrefill: () => {
    const prefill = get().prefill
    if (prefill !== null) set({ prefill: null })
    return prefill
  },
}))
