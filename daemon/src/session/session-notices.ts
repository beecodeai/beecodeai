/**
 * 会话内的提示：上一代终态的诊断文案、系统合成提醒的入队。
 *
 * 两者都只读 entry 的消息记录或往 turnQueue 里塞一条 synthetic-prompt，best-effort，
 * 失败只记日志、不影响 close/kill 的结果。
 */

import { SESSION_TERMINATED } from './control-facts'
import { terminalNotice } from './restart-continuation'
import type { SessionEntry } from './types'

export interface SessionNoticesDeps {
  readonly entries: Map<number, SessionEntry>
}

export function lastTerminalNotice(deps: SessionNoticesDeps, sessionId: number): string | null {
  const entry = deps.entries.get(sessionId)
  const reader = entry?.messageReader
  if (!reader) return null
  try {
    const facts = reader.listControlFacts(0)
    for (let i = facts.length - 1; i >= 0; i -= 1) {
      const content = facts[i].content as { type?: unknown } | null
      if (content?.type !== SESSION_TERMINATED) continue
      return terminalNotice(content)
    }
    return null
  } catch (error) {
    console.error(`[session-registry] lastTerminalNotice failed for ${sessionId}:`, error)
    return null
  }
}

export function enqueueSessionNotice(
  deps: SessionNoticesDeps,
  sessionId: number,
  text: string,
): void {
  const entry = deps.entries.get(sessionId)
  if (!entry?.turnQueue || entry.turnQueue.isClosed()) return
  try {
    entry.turnQueue.push({ kind: 'synthetic-prompt', text, source: 'session-notice' })
  } catch (error) {
    console.error(`[session-registry] enqueueSessionNotice failed for ${sessionId}:`, error)
  }
}
