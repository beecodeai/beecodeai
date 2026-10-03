/**
 * Task Draft Store — Task 详情页输入框草稿的内存持久化
 *
 * 独立 Zustand store，支持多 Task 草稿。
 * 附件保存 Server canonical Attachment identity 与 contentRef；发送时不自造路径
 * - type: 'image' | 'file'，区分图片和普通文件
 * - status: 'ready' 是已上传附件；'staged-temporary-credential' 是待发送时创建的任务凭证本地文件或粘贴文本
 * - previewData: 图片为 base64 data URL（用于预览恢复），文件为空字符串
 * agentChanges 保存「@智能体」面板暂存的待发送成员/职责指令，随下一次评论原子生效
 * task 级别粒度：每个 task 独立维护自己的草稿。
 */

import { create } from 'zustand'
import type { TaskAgentChange } from '@/lib/sdk/modules/task.js'

interface TaskDraftAttachmentBase {
  id: string
  name: string
  previewData: string
  type: 'image' | 'file'
  size: number
}

export type TaskDraftAttachment =
  | (TaskDraftAttachmentBase & {
      contentRef: string
      status: 'ready'
    })
  | (TaskDraftAttachmentBase & {
      status: 'staged-temporary-credential'
      file: File
    })
  | (TaskDraftAttachmentBase & {
      status: 'staged-temporary-credential'
      /** 粘贴文本；发送时以 utf8 上送，内容原样保留不 trim */
      text: string
    })

export interface TaskDraftData {
  text: string
  attachments: TaskDraftAttachment[]
  agentChanges: TaskAgentChange[]
}

/** 模块级常量：无草稿时的默认值，避免 selector 每次返回新对象 */
const EMPTY_DRAFT: TaskDraftData = { text: '', attachments: [], agentChanges: [] }

interface TaskDraftState {
  /** 多 Task 草稿缓存 */
  drafts: Record<string, TaskDraftData>
  /** 设置指定 Task 的文本与附件草稿（保留已暂存的成员指令） */
  setDraft: (taskId: number, text: string, attachments: TaskDraftAttachment[]) => void
  /** 设置指定 Task 的待发送成员/职责指令 */
  setDraftAgentChanges: (taskId: number, agentChanges: TaskAgentChange[]) => void
  /** 清空指定 Task 的草稿 */
  clearDraft: (taskId: number) => void
  /** 获取指定 Task 的草稿 */
  getDraft: (taskId: number) => TaskDraftData
}

export const useTaskDraftStore = create<TaskDraftState>()((set, get) => ({
  drafts: {},

  setDraft: (taskId, text, attachments) =>
    set((state) => {
      const current = state.drafts[taskId]
      return {
        drafts: {
          ...state.drafts,
          [taskId]: {
            text,
            attachments,
            agentChanges: current?.agentChanges ?? EMPTY_DRAFT.agentChanges,
          },
        },
      }
    }),

  setDraftAgentChanges: (taskId, agentChanges) =>
    set((state) => {
      const current = state.drafts[taskId]
      return {
        drafts: {
          ...state.drafts,
          [taskId]: {
            text: current?.text ?? EMPTY_DRAFT.text,
            attachments: current?.attachments ?? EMPTY_DRAFT.attachments,
            agentChanges,
          },
        },
      }
    }),

  clearDraft: (taskId) =>
    set((state) => {
      if (!(taskId in state.drafts)) return state
      const drafts = { ...state.drafts }
      delete drafts[taskId]
      return { drafts }
    }),

  getDraft: (taskId) => get().drafts[taskId] || EMPTY_DRAFT,
}))
