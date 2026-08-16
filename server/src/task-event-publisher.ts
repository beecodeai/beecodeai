export type PublishedTaskEvent = Record<string, unknown> & { id: number; taskId: number }
export class TaskEventPublisher {
  private readonly listeners = new Map<number, Set<(event: PublishedTaskEvent) => void>>()
  subscribe(taskId: number, listener: (event: PublishedTaskEvent) => void) {
    let set = this.listeners.get(taskId)
    if (!set) {
      set = new Set()
      this.listeners.set(taskId, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
      if (set?.size === 0) this.listeners.delete(taskId)
    }
  }
  publish(event: PublishedTaskEvent) {
    for (const listener of this.listeners.get(event.taskId) ?? []) {
      try {
        listener(event)
      } catch {
        /* committed event remains durable */
      }
    }
  }
}
