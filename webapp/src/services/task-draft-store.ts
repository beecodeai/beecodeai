/**
 * Task Draft Store — Task 详情页输入框草稿的内存持久化
 *
 * 独立 Zustand store，支持多 Task 草稿。
 * 图片以服务端 path + base64 previewData 格式存储：
 * - path: 服务端附件路径，发送时直接用，不重新上传
 * - previewData: base64 data URL，用于页面刷新后恢复预览
 * task 级别粒度：每个 task 独立维护自己的草稿。
 */
import { create } from 'zustand'

export interface TaskDraftImage {
  /** 服务端附件路径 */
  path: string
  /** 原始文件名 */
  name: string
  /** base64 data URL，用于预览恢复 */
  previewData: string
}

export interface TaskDraftData {
  text: string
  images: TaskDraftImage[]
}

/** 模块级常量：无草稿时的默认值，避免 selector 每次返回新对象 */
const EMPTY_DRAFT: TaskDraftData = { text: '', images: [] }

interface TaskDraftState {
  /** 多 Task 草稿缓存 */
  drafts: Record<string, TaskDraftData>
  /** 设置指定 Task 的草稿 */
  setDraft: (taskId: string, text: string, images: TaskDraftImage[]) => void
  /** 清空指定 Task 的草稿 */
  clearDraft: (taskId: string) => void
  /** 获取指定 Task 的草稿 */
  getDraft: (taskId: string) => TaskDraftData
}

export const useTaskDraftStore = create<TaskDraftState>()((set, get) => ({
  drafts: {},

  setDraft: (taskId, text, images) =>
    set((state) => ({
      drafts: {
        ...state.drafts,
        [taskId]: { text, images },
      },
    })),

  clearDraft: (taskId) =>
    set((state) => {
      if (!(taskId in state.drafts)) return state
      const drafts = { ...state.drafts }
      delete drafts[taskId]
      return { drafts }
    }),

  getDraft: (taskId) => get().drafts[taskId] || EMPTY_DRAFT,
}))
