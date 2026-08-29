import { isSdkError } from '@/lib/sdk/errors.js'

export type RelayUnavailableReason =
  | 'store-not-found'
  | 'computer-offline'
  | 'computer-deleted'
  | 'session-deleted'
  | 'unknown'

export type SessionRelayState =
  | { kind: 'subscribing' }
  | { kind: 'live' }
  | { kind: 'interrupted' }
  | { kind: 'unavailable'; reason: RelayUnavailableReason; diagnostic: string }

export interface SessionRelayClient {
  subscribeSession(sessionId: number, options: { lastSeq: number }): Promise<unknown>
  unsubscribeSession(sessionId: number): Promise<void>
}

interface Subscription {
  sessionId: number
  getLastSeq: () => number
  onState: (state: SessionRelayState) => void
  client: SessionRelayClient
  generation: number
}

function unavailableState(error: unknown): SessionRelayState {
  const diagnostic = error instanceof Error ? error.message : '实时消息订阅失败'
  if (!isSdkError(error)) return { kind: 'unavailable', reason: 'unknown', diagnostic }
  const reason: RelayUnavailableReason =
    error.code === 'MessageStoreNotFound'
      ? 'store-not-found'
      : error.code === 'ComputerOffline'
        ? 'computer-offline'
        : error.code === 'ComputerDeleted'
          ? 'computer-deleted'
          : error.code === 'SessionNotFound'
            ? 'session-deleted'
            : 'unknown'
  return { kind: 'unavailable', reason, diagnostic }
}

class SubscriptionRegistry {
  private sessions = new Map<number, Subscription>()
  private nextGeneration = 0

  async register(input: Omit<Subscription, 'generation'>): Promise<void> {
    const subscription: Subscription = { ...input, generation: ++this.nextGeneration }
    this.sessions.set(input.sessionId, subscription)
    await this.subscribe(subscription)
  }

  async unregister(sessionId: number): Promise<void> {
    const subscription = this.sessions.get(sessionId)
    if (!subscription) return
    this.sessions.delete(sessionId)
    try {
      await subscription.client.unsubscribeSession(sessionId)
    } catch {
      // Logical cancellation is authoritative locally; a closed socket or lost response is harmless.
    }
  }

  interruptAll(): void {
    for (const subscription of this.sessions.values()) {
      subscription.onState({ kind: 'interrupted' })
    }
  }

  async resumeAll(): Promise<void> {
    await Promise.allSettled(
      [...this.sessions.values()].map((subscription) => this.subscribe(subscription)),
    )
  }

  getSessionSubscriptions(): number[] {
    return [...this.sessions.keys()]
  }

  hasSession(sessionId: number): boolean {
    return this.sessions.has(sessionId)
  }

  clear(): void {
    this.sessions.clear()
  }

  private async subscribe(subscription: Subscription): Promise<void> {
    subscription.onState({ kind: 'subscribing' })
    try {
      await subscription.client.subscribeSession(subscription.sessionId, {
        lastSeq: subscription.getLastSeq(),
      })
      const current = this.sessions.get(subscription.sessionId)
      if (current !== subscription) {
        if (!current) {
          await subscription.client
            .unsubscribeSession(subscription.sessionId)
            .catch(() => undefined)
        }
        return
      }
      subscription.onState({ kind: 'live' })
    } catch (error) {
      if (this.sessions.get(subscription.sessionId) !== subscription) return
      const state = unavailableState(error)
      if (state.kind === 'unavailable' && state.reason === 'session-deleted')
        this.sessions.delete(subscription.sessionId)
      subscription.onState(state)
    }
  }
}

export const subscriptionRegistry = new SubscriptionRegistry()
