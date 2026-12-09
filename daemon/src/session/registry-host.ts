/**
 * SessionRegistry 对内部模块暴露的依赖面。
 *
 * 拆出去的消息、打开/关闭、worker 终态、idle、事件模块都只拿这个对象，各模块仍声明自己的
 * 窄依赖接口（结构化匹配），所以这里只是「一次组装、按需取用」，不扩大类对外的公开 API。
 */

import type { PromptDriverHandle } from '../services/runtime-session-factory'
import type { SessionStreamBufferManager } from './buffer'
import type { IdleTimerManager } from './idle-timer'
import type { SessionLifecycleEvents } from './session-events'
import type {
  ProjectedSessionLifecycleEvent,
  SessionCloseInfo,
  SessionEntry,
  SessionEntryStatus,
} from './types'

export interface SessionRegistryHost {
  readonly entries: Map<number, SessionEntry>
  readonly promptDrivers: Map<number, PromptDriverHandle>
  readonly buffers: SessionStreamBufferManager
  readonly idleTimers: IdleTimerManager
  readonly events: SessionLifecycleEvents
  now(): number
  touch(sessionId: number): void
  scheduleIdleCheck(sessionId: number): void
  cancelPromptDriver(sessionId: number): void
  close(
    sessionId: number,
    terminalDetails?: Record<string, unknown> & { closeCause?: 'idle_timeout' },
  ): Promise<unknown>
  releaseMessageResources(entry: SessionEntry): void
  makeSinkCleanup(): import('./sink-factory').BufferSinkCleanup
  failMessageStream(entry: SessionEntry, error: unknown): void
  failMessageStore(sessionId: number, error: unknown): void
  publishStatus(sessionId: number, status: SessionEntryStatus): void
  publishClosed(sessionId: number, info: SessionCloseInfo): void
  publishDead(sessionId: number, error: { code: string; message: string }): void
  publishTerminalFallback(sessionId: number, error: { code: string; message: string }): void
  publishTurnError(sessionId: number, error: { code: string; message: string }): void
  publishProjectedLifecycle(event: ProjectedSessionLifecycleEvent): void
  recordInputConsumed(sessionId: number, inputId: string): void
  recordTurnSettled(sessionId: number): void
  clearTurnBaseline(sessionId: number): void
  releaseTurnWaiters(sessionId: number): void
  isManagedWorker(entry: SessionEntry): boolean
  requireEntry(sessionId: number): SessionEntry
  cancelIdleTimer(sessionId: number): void
  contextResetCandidate(sessionId: number, outcome: 'completed' | 'turn-error'): void
  replyReminderCandidate(sessionId: number): void
  briefingDueCandidate(sessionId: number): void
}
