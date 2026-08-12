export type GlobalEvent = { type: 'session.updated'; session: Record<string, unknown> }
export class GlobalEventPublisher {
  private readonly listeners = new Set<(event: GlobalEvent) => void>()
  subscribe(listener: (event: GlobalEvent) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  publish(event: GlobalEvent) {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        /* consumers cannot roll back a committed projection */
      }
    }
  }
}
