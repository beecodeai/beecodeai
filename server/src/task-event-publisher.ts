export type PublishedTaskEvent = Record<string, unknown> & { id: number; task_id: string }
export class TaskEventPublisher {
  private readonly listeners = new Map<string, Set<(event: PublishedTaskEvent) => void>>()
  subscribe(taskId: string, listener: (event: PublishedTaskEvent) => void) {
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
    for (const listener of this.listeners.get(event.task_id) ?? []) {
      try {
        listener(event)
      } catch {
        /* committed event remains durable */
      }
    }
  }
}
