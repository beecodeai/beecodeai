import type { TaskEvent } from '../schemas/task-events'
import { formatTaskEvent } from '../services/event-formatter'
import { selectOpeningHistory } from '../services/opening-history-selector'
import { CONTEXT_RELOAD_TOKEN_BUDGET } from '../session/context-reset'
import type { QueuedTaskEvent, TurnQueue } from '../session/turn-queue'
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
        admitBatch: async (events, isCurrent, openingHighWaterMark, _signal) => {
          await this.options.materializeDeliveryContext?.(request, events)
          if (!isCurrent()) return
          let admittedEvents = events
          let openingHistoryOmissions: ReturnType<typeof selectOpeningHistory>['omissions'] = []
          const historyEvents = events.filter((event) => event.id <= openingHighWaterMark)
          if (historyEvents.length > 0) {
            const selection = selectOpeningHistory(historyEvents, {
              budget: CONTEXT_RELOAD_TOKEN_BUDGET,
              estimateEvent: (event) =>
                Buffer.byteLength(formatTaskEvent(event, request.agentId, false)) / 4,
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
