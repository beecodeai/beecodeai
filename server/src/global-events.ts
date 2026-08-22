export type GlobalEvent =
  | { type: 'task.created' | 'task.updated'; taskId: number }
  | { type: 'session.created' | 'session.updated'; sessionId: number; taskId: number }
  | { type: 'computer.updated'; computerId: number }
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
