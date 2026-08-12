import { type FSWatcher, watch } from 'node:fs'
import { basename, dirname } from 'node:path'
import { type ComputerConfig, type ComputerConfigRead, readComputerConfig } from './config'

export type ComputerConfigSnapshot = ComputerConfigRead & { generation: number }
export class ComputerConfigStore {
  private readonly path: string
  private watcher: FSWatcher | null = null
  private generation = 0
  private current: ComputerConfigSnapshot = { generation: 0, valid: false, issues: ['not started'] }
  private listeners = new Set<(s: ComputerConfigSnapshot) => void>()
  private loading: Promise<void> | null = null
  constructor(path: string) {
    this.path = path
  }
  snapshot(): ComputerConfigSnapshot {
    return structuredClone(this.current)
  }
  subscribe(listener: (s: ComputerConfigSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  async start(): Promise<void> {
    if (this.watcher) return
    this.watcher = watch(dirname(this.path), (_event, name) => {
      if (!name || name === basename(this.path)) void this.reload()
    })
    await this.reload()
  }
  async stop(): Promise<void> {
    this.watcher?.close()
    this.watcher = null
    await this.loading
  }
  private reload(): Promise<void> {
    if (this.loading) return this.loading
    this.loading = (async () => {
      const read = await readComputerConfig(this.path)
      this.generation++
      this.current = read.valid
        ? { generation: this.generation, valid: true, config: read.config }
        : { generation: this.generation, valid: false, issues: read.issues }
      for (const listener of this.listeners) listener(this.snapshot())
    })().finally(() => {
      this.loading = null
    })
    return this.loading
  }
}
export type { ComputerConfig }
