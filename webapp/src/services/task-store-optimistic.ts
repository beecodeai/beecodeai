/**
 * Task Store — 乐观评论更新
 *
 * 从 task-store.ts 拆分，保持主文件低于 300 行。
 */
import type { CreateCommentParams } from '@/lib/schemas/comments-rest.js'
import type {
  CommentEvent,
  TaskConfig,
  TaskEvent,
  WorkflowActionEvent,
} from '@/lib/schemas/task-events.js'
import { getWorkflowActionTarget } from '@/lib/task-workflow.js'
import { getClient } from '@/services/agent-client.js'
import { isOutcomeUnknown } from '@/services/central-mutation.js'
import { decrementOptimisticId } from '@/services/task-store-types.js'

type TaskState = {
  tasks: Record<string, TaskConfig>
  eventLogs: Record<string, TaskEvent[]>
  lastReadEventId: Record<string, number>
  loading: boolean
  error: string | null
  sending: boolean
}
type SetFn = (
  partial: TaskState | Partial<TaskState> | ((state: TaskState) => TaskState | Partial<TaskState>),
) => void
type GetFn = () => TaskState & {
  applyEvent: (event: TaskEvent) => void
  loadTask: (taskId: string) => Promise<void>
}

/**
 * 创建乐观评论相关的 actions。
 *
 * `get` 需要返回包含 `applyEvent` 的完整 store，以便成功后原位替换乐观事件。
 */
export function createOptimisticActions(set: SetFn, get: GetFn) {
  return {
    addComment: async (
      params: CreateCommentParams,
    ): Promise<{ ok: true } | { ok: false; error: string }> => {
      const client = getClient()
      if (!client) return { ok: false as const, error: '未连接 Server' }

      // 1. 插入乐观事件
      const counter = decrementOptimisticId()
      const key = `opt-${Date.now()}-${counter}`
      const task = get().tasks[params.taskId]
      const optimisticEvent: CommentEvent | WorkflowActionEvent = params.workflow_action
        ? {
            id: counter,
            taskId: params.taskId,
            type: 'workflow_action',
            workflow_action: params.workflow_action,
            authorId: params.authorId ?? 'boss',
            authorType: params.authorType,
            createdAt: Date.now(),
            old_stage: task?.workflowStage ?? 'discussing',
            new_stage: getWorkflowActionTarget(
              params.workflow_action,
              task?.workflowStage ?? 'discussing',
            ),
            content: params.content,
            optimisticStatus: 'pending',
            optimisticKey: key,
          }
        : {
            id: counter,
            taskId: params.taskId,
            type: 'comment',
            authorId: params.authorId ?? 'boss',
            authorType: params.authorType,
            createdAt: Date.now(),
            content: params.content,
            optimisticStatus: 'pending',
            optimisticKey: key,
          }
      set((state) => ({
        sending: true,
        eventLogs: {
          ...state.eventLogs,
          [params.taskId]: [...(state.eventLogs[params.taskId] ?? []), optimisticEvent],
        },
      }))

      // 2. 调用 API
      try {
        const response = await client.comment.create(params)

        // 3. 成功：设置 sending: false，调用 applyEvent 原位替换乐观事件
        set({ sending: false })
        get().applyEvent(
          response.workflow_action
            ? {
                id: response.id,
                taskId: response.taskId,
                type: 'workflow_action',
                workflow_action: response.workflow_action,
                authorId: response.authorId,
                authorType: response.authorType,
                createdAt: response.createdAt,
                old_stage: response.old_stage as WorkflowActionEvent['old_stage'],
                new_stage: response.new_stage as WorkflowActionEvent['new_stage'],
                content: response.content,
              }
            : {
                id: response.id,
                taskId: response.taskId,
                type: 'comment',
                authorId: response.authorId,
                authorType: response.authorType,
                createdAt: response.createdAt,
                content: response.content,
              },
        )
        return { ok: true as const }
      } catch (e) {
        const message = e instanceof Error ? e.message : '发送失败'
        const outcomeUnknown = isOutcomeUnknown(e)
        if (outcomeUnknown) {
          set((state) => ({
            sending: false,
            eventLogs: {
              ...state.eventLogs,
              [params.taskId]: (state.eventLogs[params.taskId] ?? []).filter(
                (event) => !('optimisticKey' in event) || event.optimisticKey !== key,
              ),
            },
          }))
          await get().loadTask(params.taskId)
          return { ok: false as const, error: '操作结果未知；已读取中心状态，未自动重试' }
        }
        set((state) => {
          const eventLogs = { ...state.eventLogs }
          const logs = eventLogs[params.taskId]
          if (logs) {
            eventLogs[params.taskId] = logs.map((ev) => {
              if ('optimisticKey' in ev && ev.optimisticKey === key) {
                return { ...ev, optimisticStatus: 'failed' as const }
              }
              return ev
            })
          }
          return { sending: false, eventLogs }
        })
        return { ok: false as const, error: message }
      }
    },

    removeOptimisticComment: (optimisticKey: string) => {
      set((state) => {
        const newEventLogs: Record<string, TaskEvent[]> = {}
        for (const [taskId, events] of Object.entries(state.eventLogs)) {
          newEventLogs[taskId] = events.filter(
            (e) => !('optimisticKey' in e) || e.optimisticKey !== optimisticKey,
          )
        }
        return { eventLogs: newEventLogs }
      })
    },

    getLastCommentPreview: (taskId: string): string | null => {
      const logs = get().eventLogs[taskId] ?? []
      // 从末尾往前找第一条 comment，取 content 前 80 字符
      for (let i = logs.length - 1; i >= 0; i--) {
        const ev = logs[i]
        if (ev.type === 'comment' && ev.content) {
          return ev.content.slice(0, 80)
        }
        if (ev.type === 'stage_changed' && (ev as { content?: string }).content) {
          return (ev as { content: string }).content.slice(0, 80)
        }
        if (ev.type === 'workflow_action' && ev.content) return ev.content.slice(0, 80)
      }
      return null
    },
  }
}
