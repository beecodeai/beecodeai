import type { TaskEvent } from '../schemas/task-events'
import type { AttachmentDelivery } from '../services/event-formatter'
import type { OpeningHistoryOmission } from '../services/opening-history-selector'

/**
 * TurnQueue 元素类型 — 支持两种投递来源。
 *
 * - task-event：DB 真实事件
 *   - 'history'：中心 Event Log catch-up 经附件整批物化后 admission
 *   - 'live'：Session opening watermark 之后产生的 Event Log catch-up admission
 * - synthetic-prompt：系统合成提醒（如 reply-reminder），不参与 DB 水位推进
 */
export type QueuedTaskEvent =
  | {
      kind: 'task-event'
      event: TaskEvent
      source: 'history' | 'live'
      attachmentPaths?: Readonly<Record<string, AttachmentDelivery>>
      openingHistoryOmissions?: readonly OpeningHistoryOmission[]
    }
  | {
      kind: 'synthetic-prompt'
      text: string
      source: 'reply-reminder' | 'background-command-continuation' | 'session-notice'
    }

/**
 * TurnQueue — 事件驱动队列（泛型版）
 *
 * 元素类型为泛型 E（当前为 QueuedTaskEvent）。
 *
 * 用途：
 *  - daemon 通过 push() 把事件入队
 *  - consumeEvents 通过 drainAll() 批量取出事件，合并成一条提示词传给 SDK
 *
 * 设计要点：
 *  - drainAll() 阻塞等待至少一条，然后清空队列返回所有事件（批量消费）
 *  - close() 终止队列，让等待中的 drainAll 返回空数组
 *  - push 唤醒等待中的 drainAll，单线程安全
 */

export class TurnQueue<E> {
  private readonly queue: E[] = []
  private resolveNext: (() => void) | null = null
  private closed = false

  pushBatch(items: readonly E[]): void {
    if (this.closed) throw new Error('TurnQueue is closed')
    if (items.length === 0) return
    this.queue.push(...items)
    const r = this.resolveNext
    this.resolveNext = null
    r?.()
  }

  push(item: E): void {
    if (this.closed) {
      throw new Error('TurnQueue is closed')
    }
    this.queue.push(item)
    const r = this.resolveNext
    this.resolveNext = null
    r?.()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    const r = this.resolveNext
    this.resolveNext = null
    r?.()
  }

  isClosed(): boolean {
    return this.closed
  }

  /**
   * 阻塞等待至少一条，然后取出所有事件（清空队列）。
   * 返回空数组表示队列已关闭。
   *
   * 用于批量消费：SDK 处理完一个 turn 后调 drainAll，一次性取走堆积的所有事件，
   * 合并成一条提示词。避免逐条消费浪费 token 和上下文。
   */
  async drainAll(): Promise<E[]> {
    while (this.queue.length === 0 && !this.closed) {
      await new Promise<void>((r) => {
        this.resolveNext = r
      })
    }
    if (this.queue.length === 0) return []
    return this.queue.splice(0)
  }
}
