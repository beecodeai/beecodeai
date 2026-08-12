import { Worker } from 'node:worker_threads'
import type { AgentRow } from '../db/agents'
import type { TaskRow } from '../db/tasks'
import { errorMessage } from '../error-utils'
import { handleTaskEvent } from '../handlers/task-event'

interface MessageSourceEvent {
  id: number
  task_id: string
  author_id: string | null
  created_at: number
  content: string
}

export interface MessageDeliveryInput {
  id: number
  content: string
  createdAt: string
  taskId: string
  taskTitle: string
  repoId: string
  authorId: string | null
}

export function buildMessageDeliveryInput(
  event: MessageSourceEvent,
  task: Pick<TaskRow, 'id' | 'title' | 'repo_id'>,
): MessageDeliveryInput {
  return {
    id: event.id,
    content: event.content,
    createdAt: new Date(event.created_at).toISOString(),
    taskId: event.task_id,
    taskTitle: task.title,
    repoId: task.repo_id,
    authorId: event.author_id,
  }
}

const DELIVERY_SCRIPT_TIMEOUT_MS = 30_000

const WORKER_SOURCE = `
  const { parentPort, workerData } = require('node:worker_threads')
  globalThis.message = workerData.message
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor

  ;(async () => {
    try {
      await new AsyncFunction(workerData.script)()
      parentPort.postMessage({ ok: true })
    } catch (error) {
      parentPort.postMessage({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  })()
`

export async function runMessageDeliveryScript(
  script: string,
  message: MessageDeliveryInput,
  timeoutMs = DELIVERY_SCRIPT_TIMEOUT_MS,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { script, message },
    })
    let settled = false
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      void worker.terminate()
      if (error) reject(error)
      else resolve()
    }
    const timeout = setTimeout(() => {
      finish(new Error(`消息投递脚本执行超过 ${timeoutMs / 1000} 秒`))
    }, timeoutMs)

    worker.once('message', (result: { ok: boolean; error?: string }) => {
      finish(result.ok ? undefined : new Error(result.error || '消息投递脚本执行失败'))
    })
    worker.once('error', (error) => finish(error))
    worker.once('messageerror', (error) => finish(error))
    worker.once('exit', (code) => {
      if (!settled) finish(new Error(`消息投递 Worker 提前退出 (${code})`))
    })
  })
}

export function deliverMessageToExternalAgents(
  event: MessageSourceEvent,
  task: Pick<TaskRow, 'id' | 'title' | 'repo_id'>,
  agents: Array<Pick<AgentRow, 'id' | 'message_delivery_script'>>,
  logSource: string,
): void {
  if (agents.length === 0) return
  const message = buildMessageDeliveryInput(event, task)

  queueMicrotask(() => {
    for (const agent of agents) {
      if (!agent.message_delivery_script) continue
      void runMessageDeliveryScript(agent.message_delivery_script, message).catch(async (error) => {
        try {
          await handleTaskEvent(
            {
              id: 0,
              task_id: event.task_id,
              type: 'comment',
              author_id: null,
              author_type: 'system',
              author_task_id: null,
              created_at: Date.now(),
              content: `⚠️ 外部 Agent "${agent.id}" 消息发送失败：${errorMessage(error)}`,
            },
            { wakeAgents: false },
          )
        } catch (systemCommentError) {
          console.error(
            `[${logSource}] Failed to record external delivery error ` +
              `(task_id=${event.task_id}, agent_id=${agent.id}):`,
            systemCommentError,
          )
        }
      })
    }
  })
}
