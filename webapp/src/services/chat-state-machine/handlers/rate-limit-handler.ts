/**
 * rate_limit_event 消息处理器 — Toast 提示限流。
 */
import { toast } from 'sonner'
import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'

export function handleRateLimit(
  msg: Record<string, unknown>,
  _session: SessionData,
  _ctx: StateMachineContext,
): void {
  const info = msg.rate_limit_info as Record<string, unknown> | undefined
  const customMessage = info?.message as string | undefined
  if (customMessage) {
    toast.warning(`请求频率超限: ${customMessage}`)
    return
  }
  const retryAfter = info?.retry_after_seconds as number | undefined
  if (typeof retryAfter === 'number') {
    toast.warning(`请求频率超限，${retryAfter} 秒后重试`)
    return
  }
  toast.warning('请求频率超限')
}
