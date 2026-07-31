/**
 * Task Draft Store — Task 详情页输入框草稿的内存持久化
 *
 * 独立 Zustand store，支持多 Task 草稿。
 * 附件以服务端 path + type 区分 + base64 previewData 格式存储：
 * - path: 服务端附件路径，发送时直接用，不重新上传
 * - type: 'image' | 'file'，区分图片和普通文件
 * - previewData: 图片为 base64 data URL（用于预览恢复），文件为空字符串
 * task 级别粒度：每个 task 独立维护自己的草稿。
 */
import { create } from 'zustand'

export interface TaskDraftAttachment {
  /** 服务端附件路径 */
  path: string
  /** 原始文件名 */
  name: string
  /** 图片：base64 data URL（用于预览恢复），文件：空字符串 */
  previewData: string
  /** 附件类型：图片或普通文件 */
  type: 'image' | 'file'
  /** 服务端确认的字节数；旧草稿可能没有此字段。 */
  size?: number
}

export interface TaskDraftData {
  text: string
  attachments: TaskDraftAttachment[]
}

/** 模块级常量：无草稿时的默认值，避免 selector 每次返回新对象 */
const EMPTY_DRAFT: TaskDraftData = { text: '', attachments: [] }

interface TaskDraftState {
  /** 多 Task 草稿缓存 */
  drafts: Record<string, TaskDraftData>
  /** 设置指定 Task 的草稿 */
  setDraft: (taskId: string, text: string, attachments: TaskDraftAttachment[]) => void
  /** 清空指定 Task 的草稿 */
  clearDraft: (taskId: string) => void
  /** 获取指定 Task 的草稿 */
  getDraft: (taskId: string) => TaskDraftData
}

export const useTaskDraftStore = create<TaskDraftState>()((set, get) => ({
  drafts: {},

  setDraft: (taskId, text, attachments) =>
    set((state) => ({
      drafts: {
        ...state.drafts,
        [taskId]: { text, attachments },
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
