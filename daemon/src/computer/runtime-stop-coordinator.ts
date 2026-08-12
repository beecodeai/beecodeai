export interface RuntimeStopDeps {
  beginDrain?(): void
  listActive(): string[]
  close(id: string, reason: 'computer_deleted' | 'daemon_shutdown'): Promise<void>
}
export class RuntimeStopCoordinator {
  private inFlight: Promise<Array<{ id: string; message: string }>> | null = null
  constructor(private readonly deps: RuntimeStopDeps) {}
  drain(
    reason: 'computer_deleted' | 'daemon_shutdown',
  ): Promise<Array<{ id: string; message: string }>> {
    if (!this.inFlight)
      this.inFlight = this.attempt(reason).finally(() => {
        this.inFlight = null
      })
    return this.inFlight
  }
  private async attempt(reason: 'computer_deleted' | 'daemon_shutdown') {
    this.deps.beginDrain?.()
    const ids = this.deps.listActive()
    const settled = await Promise.allSettled(ids.map((id) => this.deps.close(id, reason)))
    const errors: Array<{ id: string; message: string }> = []
    settled.forEach((result, index) => {
      if (result.status === 'rejected')
        errors.push({
          id: ids[index] ?? 'unknown',
          message: result.reason instanceof Error ? result.reason.message : String(result.reason),
        })
    })
    const active = new Set(this.deps.listActive())
    for (const id of active)
      if (!errors.some((error) => error.id === id))
        errors.push({ id, message: 'runtime remains active after close' })
    return errors
  }
}
