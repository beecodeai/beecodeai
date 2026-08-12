import { watch } from 'node:fs'
import { basename, dirname } from 'node:path'
import { type ComputerConfig, type ComputerConfigRead, readComputerConfig } from './config'

export interface ConfigWatcher {
  close(): void
  onError(listener: (error: Error) => void): void
}
type WatchFactory = (dir: string, onChange: (name: string | null) => void) => ConfigWatcher
const nodeWatch: WatchFactory = (dir, onChange) => {
  const watcher = watch(dir, (_event, name) => onChange(name?.toString() ?? null))
  return { close: () => watcher.close(), onError: (listener) => watcher.on('error', listener) }
}
export type ComputerConfigSnapshot = ComputerConfigRead & { generation: number }
export class ComputerConfigStore {
  private watcher: ConfigWatcher | null = null
  private generation = 0
  private current: ComputerConfigSnapshot = { generation: 0, valid: false, issues: ['not started'] }
  private listeners = new Set<(s: ComputerConfigSnapshot) => void>()
  private loading: Promise<void> | null = null
  constructor(
    private readonly path: string,
    private readonly createWatcher: WatchFactory = nodeWatch,
  ) {}
  snapshot() {
    return structuredClone(this.current)
  }
  subscribe(listener: (s: ComputerConfigSnapshot) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  async start() {
    if (this.watcher) return
    try {
      this.watcher = this.createWatcher(dirname(this.path), (name) => {
        if (!name || name === basename(this.path)) void this.reload()
      })
      this.watcher.onError((error) => this.publishInvalid(`watch: ${error.message}`))
      await this.reload()
    } catch (error) {
      this.publishInvalid(`watch: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  async stop() {
    this.watcher?.close()
    this.watcher = null
    await this.loading
  }
  private publishInvalid(issue: string) {
    this.generation++
    this.current = { generation: this.generation, valid: false, issues: [issue] }
    this.notify()
  }
  private notify() {
    for (const listener of this.listeners) listener(this.snapshot())
  }
  private reload() {
    if (this.loading) return this.loading
    this.loading = (async () => {
      const read = await readComputerConfig(this.path)
      this.generation++
      this.current = read.valid
        ? { generation: this.generation, valid: true, config: read.config }
        : { generation: this.generation, valid: false, issues: read.issues }
      this.notify()
    })().finally(() => {
      this.loading = null
    })
    return this.loading
  }
}
export type { ComputerConfig }
