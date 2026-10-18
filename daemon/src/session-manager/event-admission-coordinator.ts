import { posix, resolve, sep } from 'node:path'
import type { TaskEvent } from '../schemas/task-events'
import { type AttachmentDelivery, formatTaskEvent } from '../services/event-formatter'
import { selectOpeningHistory } from '../services/opening-history-selector'
import { CONTEXT_RELOAD_TOKEN_BUDGET } from '../session/context-reset'
import type { QueuedTaskEvent, TurnQueue } from '../session/turn-queue'
import { extractAttachmentRelpaths } from '../utils/markdown-attachments'
import type { MaterializedAttachment } from './attachment-materializer'
import { type CatchUpPage, EventCatchUpLane } from './event-catch-up-lane'
import type { EnsureSessionRequest } from './session-manager'

interface FetchRequest extends EnsureSessionRequest {
  afterEventId: number
}

export interface EventAdmissionCoordinatorOptions {
  persistedCursor(sessionId: number): number
  fetchPage(request: FetchRequest): Promise<
    CatchUpPage<TaskEvent> & {
      agentIds: number[]
      agentIdentities?: Array<{ id: number; name: string }>
      userIdentities?: Array<{ id: number; name: string }>
      ownerUserId?: number | null
      createdByUserId?: number | null
    }
  >
  materializeDeliveryContext?(request: EnsureSessionRequest, events: TaskEvent[]): Promise<void>
  materialize(
    taskId: number,
    refs: string[],
    signal: AbortSignal,
  ): Promise<MaterializedAttachment[]>
  uploadsRoot(taskId: number): string
  queueForSession(sessionId: number): TurnQueue<QueuedTaskEvent> | undefined
  sleep?(delayMs: number): Promise<void>
  onError?(sessionId: number, error: unknown): void
  /** 终态错误（如鉴权 401/403）：停止该 Session 的事件消费。 */
  isTerminalError?(error: unknown): boolean
  onAdmitted?(sessionId: number, events: TaskEvent[]): void
  onAgentIds?(sessionId: number, agentIds: number[]): void
  onAgentIdentities?(sessionId: number, identities: Array<{ id: number; name: string }>): void
  onUserIdentities?(sessionId: number, identities: Array<{ id: number; name: string }>): void
  onTaskUsers?(
    sessionId: number,
    users: { ownerUserId: number | null; createdByUserId: number | null },
  ): void
}

function attachmentRefs(events: TaskEvent[]): string[] {
  const refs = new Set<string>()
  for (const event of events) {
    const content = 'content' in event && typeof event.content === 'string' ? event.content : ''
    for (const relative of extractAttachmentRelpaths(content))
      refs.add(`mention://attachment/${relative}`)
  }
  return [...refs]
}

/** Owns exactly one catch-up/admission lane for each locally ensured Session. */
export class EventAdmissionCoordinator {
  private readonly lanes = new Map<number, EventCatchUpLane<TaskEvent>>()
  private readonly options: EventAdmissionCoordinatorOptions

  constructor(options: EventAdmissionCoordinatorOptions) {
    this.options = options
  }

  get laneCount(): number {
    return this.lanes.size
  }

  /**
   * 为一批事件物化附件本地路径。`admitBatch` 与回复屏障的 readUnread 共用同一实现，
   * 保证 CLI 交付的正文与正常投递的 `<attachment-paths>` 完全一致。
   */
  async materializeAttachmentPaths(
    taskId: number,
    events: TaskEvent[],
    signal: AbortSignal,
  ): Promise<Record<string, AttachmentDelivery>> {
    const refs = attachmentRefs(events)
    const materialized = await this.options.materialize(taskId, refs, signal)
    const expectedRefs = new Set(refs)
    const uploadsRoot = resolve(this.options.uploadsRoot(taskId))
    const attachmentPaths: Record<string, AttachmentDelivery> = {}
    for (const item of materialized) {
      if (!expectedRefs.has(item.ref) || attachmentPaths[item.ref])
        throw new Error('Attachment path mapping does not match requested refs')
      if (item.error && !item.path) {
        attachmentPaths[item.ref] = { error: item.error }
        continue
      }
      if (!item.path || item.error) throw new Error('Attachment materialization result is invalid')
      const relative = item.ref.slice('mention://attachment/'.length)
      const expectedPath = resolve(uploadsRoot, ...relative.split('/'))
      const canonicalPath = resolve(item.path)
      if (
        item.path !== canonicalPath ||
        canonicalPath !== expectedPath ||
        !canonicalPath.startsWith(`${uploadsRoot}${sep}`) ||
        posix.normalize(relative) !== relative
      )
        throw new Error('Attachment path mapping is outside the Task uploads root')
      attachmentPaths[item.ref] = { path: canonicalPath }
    }
    if (Object.keys(attachmentPaths).length !== expectedRefs.size)
      throw new Error('Attachment path mapping is incomplete')
    return attachmentPaths
  }

  /**
   * 复用与正常投递同一套的 delivery context 物化（repo/credential 节点）。
   * 回复屏障的 readUnread 在 formatBatch 前调用它，避免 CLI 正文静默少掉 context。
   */
  async materializeDeliveryContext(
    request: EnsureSessionRequest,
    events: TaskEvent[],
  ): Promise<void> {
    await this.options.materializeDeliveryContext?.(request, events)
  }

  wake(request: EnsureSessionRequest): void {
    let lane = this.lanes.get(request.sessionId)
    if (!lane) {
      lane = new EventCatchUpLane<TaskEvent>({
        sessionId: request.sessionId,
        taskId: request.taskId,
        persistedCursor: () => this.options.persistedCursor(request.sessionId),
        fetchPage: (afterEventId) => this.options.fetchPage({ ...request, afterEventId }),
        admitBatch: async (events, isCurrent, openingHighWaterMark, signal) => {
          await this.options.materializeDeliveryContext?.(request, events)
          if (!isCurrent()) return
          const attachmentPaths = await this.materializeAttachmentPaths(
            request.taskId,
            events,
            signal,
          )
          if (!isCurrent()) return
          let admittedEvents = events
          let openingHistoryOmissions: ReturnType<typeof selectOpeningHistory>['omissions'] = []
          const historyEvents = events.filter((event) => event.id <= openingHighWaterMark)
          if (historyEvents.length > 0) {
            const selection = selectOpeningHistory(historyEvents, {
              budget: CONTEXT_RELOAD_TOKEN_BUDGET,
              estimateEvent: (event) =>
                Buffer.byteLength(formatTaskEvent(event, request.agentId, false, attachmentPaths)) /
                4,
              estimateOmission: (omission) =>
                Buffer.byteLength(
                  `<task-events-omitted from-id="${omission.fromId}" to-id="${omission.toId}" count="${omission.count}" />`,
                ) / 4,
            })
            admittedEvents = [
              ...selection.events,
              ...events.filter((event) => event.id > openingHighWaterMark),
            ]
            openingHistoryOmissions = selection.omissions
            if (selection.filtered) {
              console.info(
                JSON.stringify({
                  component: 'event-admission',
                  kind: 'opening-history-trimmed',
                  taskId: request.taskId,
                  sessionId: request.sessionId,
                  retainedCount: selection.events.length,
                  omittedCount: selection.omissions.reduce(
                    (sum, omission) => sum + omission.count,
                    0,
                  ),
                  estimatedTokens: Math.ceil(selection.estimatedTokens),
                  ...(selection.overflow ? { overflow: true } : {}),
                }),
              )
            }
          }
          const queue = this.options.queueForSession(request.sessionId)
          if (!queue) throw new Error(`Session ${request.sessionId} TurnQueue is unavailable`)
          queue.pushBatch(
            admittedEvents.map(
              (event, index) =>
                ({
                  kind: 'task-event',
                  event,
                  source: event.id <= openingHighWaterMark ? 'history' : 'live',
                  attachmentPaths,
                  ...(index === 0 && openingHistoryOmissions.length > 0
                    ? { openingHistoryOmissions }
                    : {}),
                }) as const,
            ),
          )
          this.options.onAdmitted?.(request.sessionId, admittedEvents)
        },
        sleep: this.options.sleep,
        onPage: (page) => {
          const typed = page as CatchUpPage<TaskEvent> & {
            agentIds: number[]
            agentIdentities: Array<{ id: number; name: string }>
            userIdentities: Array<{ id: number; name: string }>
            ownerUserId: number | null
            createdByUserId: number | null
          }
          this.options.onAgentIds?.(request.sessionId, typed.agentIds)
          this.options.onAgentIdentities?.(request.sessionId, typed.agentIdentities ?? [])
          this.options.onUserIdentities?.(request.sessionId, typed.userIdentities ?? [])
          this.options.onTaskUsers?.(request.sessionId, {
            ownerUserId: typed.ownerUserId ?? null,
            createdByUserId: typed.createdByUserId ?? null,
          })
        },
        onError: (error) => this.options.onError?.(request.sessionId, error),
        isTerminalError: this.options.isTerminalError,
      })
      this.lanes.set(request.sessionId, lane)
    }
    lane.wake()
  }

  error(sessionId: number): unknown {
    return this.lanes.get(sessionId)?.error ?? null
  }

  waitForIdle(sessionId: number): Promise<void> {
    return this.lanes.get(sessionId)?.waitForIdle() ?? Promise.resolve()
  }

  async close(sessionId: number): Promise<void> {
    const lane = this.lanes.get(sessionId)
    if (!lane) return
    lane.close()
    this.lanes.delete(sessionId)
    await lane.waitForIdle()
  }

  committed(sessionId: number, committedThrough: number): void {
    const lane = this.lanes.get(sessionId)
    if (!lane) throw new Error(`Session ${sessionId} catch-up lane is unavailable`)
    lane.committed(committedThrough)
  }
}
