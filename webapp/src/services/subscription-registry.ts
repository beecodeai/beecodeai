/** Session Message relay subscriptions retained for BPR 4 migration. */
class SubscriptionRegistry {
  private sessions = new Set<string>()

  registerSession(sessionId: string): void {
    this.sessions.add(sessionId)
  }

  unregisterSession(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  getSessionSubscriptions(): string[] {
    return Array.from(this.sessions)
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId)
  }

  clear(): void {
    this.sessions.clear()
  }
}

export const subscriptionRegistry = new SubscriptionRegistry()
