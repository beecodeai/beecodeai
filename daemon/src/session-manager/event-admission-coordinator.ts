import { posix, resolve, sep } from 'node:path'
import type { TaskEvent } from '../schemas/task-events'
import type { QueuedTaskEvent, TurnQueue } from '../session/turn-queue'
import { extractAttachmentRelpaths } from '../utils/markdown-attachments'
import type { MaterializedAttachment } from './attachment-materializer'
import { type CatchUpPage, EventCatchUpLane } from './event-catch-up-lane'
import type { EnsureSessionRequest } from './session-manager'

interface FetchRequest extends EnsureSessionRequest {
  afterEventId: number
}

export interface EventAdmissionCoordinatorOptions {
  persistedCursor(sessionId: string): number
  fetchPage(request: FetchRequest): Promise<CatchUpPage<TaskEvent>>
  materialize(sessionId: string, refs: string[]): Promise<MaterializedAttachment[]>
  uploadsRoot(sessionId: string): string
  queueForSession(sessionId: string): TurnQueue<QueuedTaskEvent> | undefined
  sleep?(delayMs: number): Promise<void>
  onError?(sessionId: string, error: unknown): void
  onAdmitted?(sessionId: string, events: TaskEvent[]): void
}

function attachmentRefs(events: TaskEvent[]): string[] {
  const refs = new Set<string>()
  for (const event of events) {
    const content = 'content' in event && typeof event.content === 'string' ? event.content : ''
    for (const relative of extractAttachmentRelpaths(content)) refs.add(`attachment://${relative}`)
  }
  return [...refs]
}

/** Owns exactly one catch-up/admission lane for each locally ensured Session. */
export class EventAdmissionCoordinator {
  private readonly lanes = new Map<string, EventCatchUpLane<TaskEvent>>()
  private readonly options: EventAdmissionCoordinatorOptions

  constructor(options: EventAdmissionCoordinatorOptions) {
    this.options = options
  }

  get laneCount(): number {
    return this.lanes.size
  }

  wake(request: EnsureSessionRequest): void {
    let lane = this.lanes.get(request.session_id)
    if (!lane) {
      lane = new EventCatchUpLane<TaskEvent>({
        sessionId: request.session_id,
        taskId: request.task_id,
        persistedCursor: () => this.options.persistedCursor(request.session_id),
        fetchPage: (afterEventId) => this.options.fetchPage({ ...request, afterEventId }),
        admitBatch: async (events, isCurrent) => {
          const refs = attachmentRefs(events)
          const materialized = await this.options.materialize(request.session_id, refs)
          if (!isCurrent()) return
          const expectedRefs = new Set(refs)
          const uploadsRoot = resolve(this.options.uploadsRoot(request.session_id))
          const attachmentPaths: Record<string, string> = {}
          for (const item of materialized) {
            if (!expectedRefs.has(item.ref) || attachmentPaths[item.ref])
              throw new Error('Attachment path mapping does not match requested refs')
            const relative = item.ref.slice('attachment://'.length)
            const expectedPath = resolve(uploadsRoot, ...relative.split('/'))
            const canonicalPath = resolve(item.path)
            if (
              item.path !== canonicalPath ||
              canonicalPath !== expectedPath ||
              !canonicalPath.startsWith(`${uploadsRoot}${sep}`) ||
              posix.normalize(relative) !== relative
            )
              throw new Error('Attachment path mapping is outside the Session uploads root')
            attachmentPaths[item.ref] = canonicalPath
          }
          if (Object.keys(attachmentPaths).length !== expectedRefs.size)
            throw new Error('Attachment path mapping is incomplete')
          const queue = this.options.queueForSession(request.session_id)
          if (!queue) throw new Error(`Session ${request.session_id} TurnQueue is unavailable`)
          queue.pushBatch(
            events.map(
              (event) =>
                ({ kind: 'task-event', event, source: 'history', attachmentPaths }) as const,
            ),
          )
          this.options.onAdmitted?.(request.session_id, events)
        },
        sleep: this.options.sleep,
        onError: (error) => this.options.onError?.(request.session_id, error),
      })
      this.lanes.set(request.session_id, lane)
    }
    lane.wake()
  }

  error(sessionId: string): unknown {
    return this.lanes.get(sessionId)?.error ?? null
  }

  waitForIdle(sessionId: string): Promise<void> {
    return this.lanes.get(sessionId)?.waitForIdle() ?? Promise.resolve()
  }

  async close(sessionId: string): Promise<void> {
    const lane = this.lanes.get(sessionId)
    if (!lane) return
    lane.close()
    this.lanes.delete(sessionId)
    await lane.waitForIdle()
  }

  committed(sessionId: string, committedThrough: number): void {
    const lane = this.lanes.get(sessionId)
    if (!lane) throw new Error(`Session ${sessionId} catch-up lane is unavailable`)
    lane.committed(committedThrough)
  }
}
