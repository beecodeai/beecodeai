export type HumanSessionRevocationListener = (authSessionIds: readonly number[]) => void

export class HumanSessionRevocations {
  private readonly listeners = new Set<HumanSessionRevocationListener>()

  subscribe(listener: HumanSessionRevocationListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  publish(authSessionIds: readonly number[]): void {
    if (authSessionIds.length === 0) return
    for (const listener of this.listeners) listener(authSessionIds)
  }
}
