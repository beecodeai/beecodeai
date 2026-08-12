export type GlobalEvent =
  | { type: 'task.created' | 'task.updated'; task: Record<string, unknown> }
  | { type: 'session.created' | 'session.updated'; session: Record<string, unknown> }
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
        /* committed projection remains durable */
      }
    }
  }
}
