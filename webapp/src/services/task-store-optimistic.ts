/**
 * Task Store — 乐观评论更新
 *
 * 从 task-store.ts 拆分，保持主文件低于 300 行。
 */
import type { CreateCommentParams } from '@/lib/schemas/comments-api.js'
import type {
  CommentEvent,
  TaskConfig,
  TaskEvent,
  WorkflowActionEvent,
} from '@/lib/schemas/task-events.js'
import { errorText } from '@/lib/sdk'
import { getWorkflowActionTarget } from '@/lib/task-workflow.js'
import { getClient } from '@/services/agent-client.js'
import { isOutcomeUnknown } from '@/services/central-mutation.js'
import { decrementOptimisticId } from '@/services/task-store-types.js'

type TaskState = {
  taskById: Record<string, TaskConfig>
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
  loadTask: (taskId: number) => Promise<void>
  markReadThrough: (taskId: number, eventId: number) => void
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
      if (!client) return { ok: false as const, error: '未连接服务器' }

      // 1. 插入乐观事件
      const counter = decrementOptimisticId()
      const key = `opt-${Date.now()}-${counter}`
      const task = get().taskById[params.taskId]
      const optimisticEvent: CommentEvent | WorkflowActionEvent = params.workflowAction
        ? {
            id: counter,
            taskId: params.taskId,
            type: 'workflow_action',
            workflowAction: params.workflowAction,
            authorId: null,
            authorType: 'user',
            createdAt: Date.now(),
            oldStage: task?.workflowStage ?? 'discussing',
            newStage: getWorkflowActionTarget(
              params.workflowAction,
              task?.workflowStage ?? 'discussing',
            ),
            content: params.content,
            pendingAgentChanges: params.agentChanges,
            optimisticStatus: 'pending',
            optimisticKey: key,
          }
        : {
            id: counter,
            taskId: params.taskId,
            type: 'comment',
            authorId: null,
            authorType: 'user',
            createdAt: Date.now(),
            content: params.content,
            pendingAgentChanges: params.agentChanges,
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

        // 3. 成功：先按本次 optimisticKey 精确删除乐观事件。
        // no-op 响应为空对象，不产生 canonical 事件，也不推进事件水位。
        set((state) => ({
          sending: false,
          eventLogs: {
            ...state.eventLogs,
            [params.taskId]: (state.eventLogs[params.taskId] ?? []).filter(
              (event) => !('optimisticKey' in event) || event.optimisticKey !== key,
            ),
          },
        }))
        if (!('id' in response)) return { ok: true as const }

        const commentResponse = response as import('@/lib/schemas/comments-api.js').CommentResponse
        get().applyEvent(
          commentResponse.workflowAction
            ? {
                id: commentResponse.id,
                taskId: commentResponse.taskId,
                type: 'workflow_action',
                workflowAction: commentResponse.workflowAction,
                authorId: commentResponse.authorId,
                authorType: commentResponse.authorType,
                createdAt: commentResponse.createdAt,
                oldStage: commentResponse.oldStage as WorkflowActionEvent['oldStage'],
                newStage: commentResponse.newStage as WorkflowActionEvent['newStage'],
                content: commentResponse.content,
                agentChanges: commentResponse.agentChanges,
              }
            : {
                id: commentResponse.id,
                taskId: commentResponse.taskId,
                type: 'comment',
                authorId: commentResponse.authorId,
                authorType: commentResponse.authorType,
                createdAt: commentResponse.createdAt,
                content: commentResponse.content,
                agentChanges: commentResponse.agentChanges,
              },
        )
        get().markReadThrough(commentResponse.taskId, commentResponse.id)
        return { ok: true as const }
      } catch (e) {
        // 只读演示账号的写操作由全局弹窗提示：不保留失败气泡、不重复 toast，避免和弹窗叠在一起。
        if ((e as { code?: string }).code === 'ReadOnlyAccount') {
          set((state) => ({
            sending: false,
            eventLogs: {
              ...state.eventLogs,
              [params.taskId]: (state.eventLogs[params.taskId] ?? []).filter(
                (event) => !('optimisticKey' in event) || event.optimisticKey !== key,
              ),
            },
          }))
          return { ok: false as const, error: '' }
        }
        const message = errorText(e)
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

    getLastCommentPreview: (taskId: number): string | null => {
      const logs = get().eventLogs[taskId] ?? []
      // 从末尾往前找第一条 comment，取 content 前 80 字符
      for (let i = logs.length - 1; i >= 0; i--) {
        const ev = logs[i]
        if (
          (ev.type === 'comment' ||
            ev.type === 'auto_follow_up' ||
            ev.type === 'pull_request_merged' ||
            ev.type === 'workflow_action') &&
          ev.content
        )
          return ev.content.slice(0, 80)
      }
      return null
    },
  }
}
