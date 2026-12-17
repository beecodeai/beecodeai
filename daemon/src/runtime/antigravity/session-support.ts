import type { RuntimeOutput } from '../interface'
import type { AntigravityChunkAggregator } from './chunk-aggregator'

export interface PromptRequestState {
  inputId: string
  text: string
  state: 'pending' | 'resolved' | 'rejected'
  inputConsumedEmitted: boolean
  deferred: boolean
}

export interface ActiveTurn {
  aggregator: AntigravityChunkAggregator
  requests: PromptRequestState[]
  latest: PromptRequestState | null
  usage: Record<string, number> | undefined
  interruptRequested: boolean
  finalized: boolean
  terminal: Promise<void>
  resolveTerminal(): void
}

export interface DeferredInput {
  inputId: string
  text: string
}

export class OutputQueue implements AsyncIterable<RuntimeOutput> {
  private items: RuntimeOutput[] = []
  private waiter: ((result: IteratorResult<RuntimeOutput>) => void) | null = null
  private closed = false

  push(item: RuntimeOutput): void {
    if (this.closed) return
    if (this.waiter) {
      const waiter = this.waiter
      this.waiter = null
      waiter({ value: item, done: false })
      return
    }
    this.items.push(item)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.waiter) {
      const waiter = this.waiter
      this.waiter = null
      waiter({ value: undefined as unknown as RuntimeOutput, done: true })
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<RuntimeOutput> {
    for (;;) {
      if (this.items.length > 0) {
        yield this.items.shift() as RuntimeOutput
        continue
      }
      if (this.closed) return
      const result = await new Promise<IteratorResult<RuntimeOutput>>((resolve) => {
        this.waiter = resolve
      })
      if (result.done) return
      yield result.value
    }
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isPermissionWaitRejection(error: unknown): boolean {
  if (!isRecord(error)) return false
  const message =
    typeof error.message === 'string'
      ? error.message
      : typeof error.data === 'string'
        ? error.data
        : ''
  return error.code === -32603 && message.includes('waiting for a permission or question answer')
}

export function accumulateUsage(turn: ActiveTurn, usage: unknown): void {
  if (!isRecord(usage)) return
  const next: Record<string, number> = { ...(turn.usage ?? {}) }
  for (const [key, value] of Object.entries(usage)) {
    if (typeof value === 'number' && Number.isFinite(value)) next[key] = (next[key] ?? 0) + value
  }
  if (Object.keys(next).length > 0) turn.usage = next
}
