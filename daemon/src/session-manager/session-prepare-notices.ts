/**
 * 会话内的准备阶段通知。
 *
 * prepare 失败、代码库未就绪时，把原因写进该会话自己的 Message Store，供会话详情页展示。
 * 路径直接用 taskId 推导，不依赖 Server（失败本身可能就是 Server 故障）；写失败只记日志、绝不抛出。
 */

import { randomUUID } from 'node:crypto'
import { sessionStorePath } from '../services/task-paths'
import { SESSION_TERMINATED } from '../session/control-facts'
import { SessionMessageWriter } from '../session/message-store/sqlite-store'

export function persistPrepareFailureNotice(params: {
  sessionId: number
  taskId: number
  runtimeType: string | null
  error: unknown
}): void {
  try {
    const message = rootErrorMessage(params.error)
    const notice = `服务提示：本次会话启动失败：${message}。请检查设备与版本后重试。`
    const runtimeType = params.runtimeType ?? 'unknown'
    const timestamp = Date.now()
    const writer = new SessionMessageWriter(
      params.sessionId,
      sessionStorePath(params.taskId, params.sessionId),
    )
    try {
      writer.append(
        {
          runtimeType,
          kind: 'raw',
          contentType: 'error',
          refSeq: null,
          content: JSON.stringify({ code: 'PREPARE_FAILED', message, notice }),
          createdAt: timestamp,
        },
        [
          {
            runtimeType,
            kind: 'normalized',
            contentType: SESSION_TERMINATED,
            refSeq: null,
            content: JSON.stringify({
              reason: 'dead',
              code: 'PREPARE_FAILED',
              message,
              notice,
            }),
            createdAt: timestamp,
          },
        ],
      )
    } finally {
      writer.close()
    }
  } catch (error) {
    console.error(
      `[session-manager] prepare failure notice persist failed for session ${params.sessionId}:`,
      error,
    )
  }
}

export function persistRepoPreparationNotice(params: {
  sessionId: number
  taskId: number
  runtimeType: string
  text: string
}): void {
  try {
    const timestamp = Date.now()
    const runtimeType = params.runtimeType
    const writer = new SessionMessageWriter(
      params.sessionId,
      sessionStorePath(params.taskId, params.sessionId),
    )
    try {
      writer.append(
        {
          runtimeType,
          kind: 'raw',
          contentType: 'error',
          refSeq: null,
          content: JSON.stringify({ code: 'REPO_NOT_READY', message: params.text }),
          createdAt: timestamp,
        },
        [
          {
            runtimeType,
            kind: 'normalized',
            contentType: 'sdk_message',
            refSeq: null,
            content: JSON.stringify({
              type: 'system',
              subtype: 'notification',
              key: 'repo_not_ready',
              text: params.text,
              priority: 'immediate',
              uuid: randomUUID(),
              sessionId: String(params.sessionId),
            }),
            createdAt: timestamp,
          },
        ],
      )
    } finally {
      writer.close()
    }
  } catch (error) {
    console.error(
      `[session-manager] repo preparation notice persist failed for session ${params.sessionId}:`,
      error,
    )
  }
}

function rootErrorMessage(error: unknown): string {
  const seen = new Set<unknown>()
  let current: unknown = error
  let message = ''
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current)
    if (current.message) message = current.message
    current = (current as { cause?: unknown }).cause
  }
  return message || String(error)
}
