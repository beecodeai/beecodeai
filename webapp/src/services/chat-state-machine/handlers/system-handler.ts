/**
 * system 消息处理器 — 按 subtype 分发。
 *
 * task_started / task_progress / task_notification → 忽略（SubagentBlock 由 tool_use(Agent) 驱动）
 * task_updated → 忽略（同上）
 * notification/status → 更新 data.statusText（StatusBar 横幅）
 * api_retry → Toast 提示
 * permission_denied → 追加错误文本块
 * 其他              → 忽略
 */
import { toast } from 'sonner'
import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'
import type { ContentBlock } from '@/types/chat.js'
import { ensureAssistantResponse, getCurrentTurn, nextId } from '../helpers.js'

function appendStatusText(session: SessionData, text: string | undefined | null): void {
  if (!text) {
    session.statusText = null
    return
  }
  session.statusText = text
}

function handlePermissionDenied(
  msg: Record<string, unknown>,
  session: SessionData,
  ctx: StateMachineContext,
): void {
  const turn = getCurrentTurn(session)
  if (!turn) return
  const response = ensureAssistantResponse(turn, session, ctx)
  const reason = (msg.reason as string) || (msg.message as string) || 'Permission denied'
  const block: ContentBlock = { type: 'text', id: nextId(ctx, 'blk'), content: `⛔ ${reason}` }
  response.blocks.push(block)
}

export function handleSystemMessage(
  msg: Record<string, unknown>,
  session: SessionData,
  ctx: StateMachineContext,
): void {
  const subtype = msg.subtype as string
  switch (subtype) {
    // SubagentBlock 由 tool_use(Agent) 驱动，忽略 task_started/task_progress/task_notification/task_updated
    case 'task_started':
    case 'task_progress':
    case 'task_notification':
    case 'task_updated':
      return
    case 'notification':
      appendStatusText(session, (msg.message as string) || (msg.text as string))
      return
    case 'status':
      appendStatusText(session, (msg.status as string) || (msg.message as string))
      return
    case 'api_retry': {
      const attempt = msg.attempt as number | undefined
      const maxRetries = msg.max_retries as number | undefined
      const errorType = msg.error as string | undefined
      const errorStatus = msg.error_status as number | null | undefined
      const parts: string[] = ['API 重试']
      if (attempt != null && maxRetries != null) {
        parts.push(`(${attempt}/${maxRetries})`)
      }
      if (errorType) {
        const labels: Record<string, string> = {
          authentication_failed: '认证失败',
          oauth_org_not_allowed: 'OAuth 组织不允许',
          billing_error: '计费错误',
          rate_limit: '频率限制',
          invalid_request: '请求无效',
          server_error: '服务端错误',
          max_output_tokens: '输出 token 超限',
        }
        parts.push(`— ${labels[errorType] ?? errorType}`)
      }
      if (errorStatus != null) {
        parts.push(`(HTTP ${errorStatus})`)
      }
      toast.warning(parts.join(' '))
      return
    }
    case 'permission_denied':
      handlePermissionDenied(msg, session, ctx)
      return
    default:
      return
  }
}
