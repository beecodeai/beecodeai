import type { TaskEvent } from '../schemas/task-events'
import { formatTaskEvent } from '../services/event-formatter'
import { selectOpeningHistory } from '../services/opening-history-selector'
import { CONTEXT_RELOAD_TOKEN_BUDGET } from '../session/context-reset'
import type { QueuedTaskEvent, TurnQueue } from '../session/turn-queue'
import { type CatchUpPage, EventCatchUpLane } from './event-catch-up-lane'
import type { EnsureSessionRequest } from './session-manager-contract'

/** catch-up 页里跟随事件一起下发的身份信息（旧 Server 可能缺席其余字段）。 */
export interface CatchUpPageIdentities {
  agentIds: number[]
  agentIdentities?: Array<{ id: number; name: string }>
  userIdentities?: Array<{ id: number; name: string }>
  programTokenIdentities?: Array<{ id: number; name: string }>
  taskIdentities?: Array<{ id: number; title: string }>
  workfiles?: Array<{ ref: string; canonicalPath: string }>
  ownerUserId?: number | null
  createdByUserId?: number | null
}

interface FetchRequest extends EnsureSessionRequest {
  afterEventId: number
}

export interface EventAdmissionCoordinatorOptions {
  persistedCursor(sessionId: number): number
  fetchPage(request: FetchRequest): Promise<CatchUpPage<TaskEvent> & CatchUpPageIdentities>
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
  onProgramTokenIdentities?(
    sessionId: number,
    identities: Array<{ id: number; name: string }>,
  ): void
  onTaskIdentities?(sessionId: number, identities: Array<{ id: number; title: string }>): void
  onWorkfiles?(sessionId: number, workfiles: Array<{ ref: string; canonicalPath: string }>): void
  onTaskUsers?(
    sessionId: number,
    users: { ownerUserId: number | null; createdByUserId: number | null },
  ): void
}

/** 主动追平的结果；只有 'ok' 表示事件流已跑空且期间无错误。 */
export type CatchUpOutcome = 'ok' | 'lane-unavailable' | 'closed' | 'error' | 'timeout'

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
        // lane 的 CatchUpPage 类型抹掉了随页下发的身份字段，运行时仍在；登记处按 identity bag 取用
        onPage: (page) =>
          this.registerPage(
            request.sessionId,
            page as CatchUpPage<TaskEvent> & CatchUpPageIdentities,
          ),
        onError: (error) => this.options.onError?.(request.sessionId, error),
        isTerminalError: this.options.isTerminalError,
      })
      this.lanes.set(request.sessionId, lane)
    }
    lane.wake()
  }

  /** 把 catch-up 页里的身份登记进投递上下文；正常投递 lane 与回复屏障分页共用。 */
  registerPage(sessionId: number, page: CatchUpPageIdentities): void {
    this.options.onAgentIds?.(sessionId, page.agentIds)
    this.options.onAgentIdentities?.(sessionId, page.agentIdentities ?? [])
    this.options.onUserIdentities?.(sessionId, page.userIdentities ?? [])
    this.options.onProgramTokenIdentities?.(sessionId, page.programTokenIdentities ?? [])
    this.options.onTaskIdentities?.(sessionId, page.taskIdentities ?? [])
    this.options.onWorkfiles?.(sessionId, page.workfiles ?? [])
    this.options.onTaskUsers?.(sessionId, {
      ownerUserId: page.ownerUserId ?? null,
      createdByUserId: page.createdByUserId ?? null,
    })
  }

  error(sessionId: number): unknown {
    return this.lanes.get(sessionId)?.error ?? null
  }

  waitForIdle(sessionId: number): Promise<void> {
    return this.lanes.get(sessionId)?.waitForIdle() ?? Promise.resolve()
  }

  /**
   * 主动追平本会话事件流；用于 turn 终态后的回复提醒判定。
   * lane 不存在时不新建——不能沿用 waitForIdle 的「无 lane 直接 resolved」语义，
   * 否则会被当成追平成功。
   */
  async catchUp(sessionId: number, deadlineMs: number): Promise<CatchUpOutcome> {
    const lane = this.lanes.get(sessionId)
    if (!lane) return 'lane-unavailable'
    return lane.drainUntilIdle(deadlineMs)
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
