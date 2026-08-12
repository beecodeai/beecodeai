import { watch } from 'node:fs'
import { basename, dirname } from 'node:path'
import { type ComputerConfigRead, readComputerConfig } from './config'

export interface ConfigWatcher {
  close(): void
  onError(listener: (error: Error) => void): void
}
export type WatchFactory = (dir: string, onChange: (name: string | null) => void) => ConfigWatcher
const nodeWatch: WatchFactory = (dir, onChange) => {
  const watcher = watch(dir, (_event, name) => onChange(name?.toString() ?? null))
  return { close: () => watcher.close(), onError: (listener) => watcher.on('error', listener) }
}
const defaultRecoverySleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export type ComputerConfigSnapshot = ComputerConfigRead & { generation: number }
export class ComputerConfigStore {
  private watcher: ConfigWatcher | null = null
  private generation = 0
  private current: ComputerConfigSnapshot = { generation: 0, valid: false, issues: ['not started'] }
  private listeners = new Set<(snapshot: ComputerConfigSnapshot) => void>()
  private loading: Promise<void> | null = null
  private recovery: Promise<void> | null = null
  private recoveryWake: (() => void) | null = null
  private started = false
  private stopped = false

  constructor(
    private readonly path: string,
    private readonly createWatcher: WatchFactory = nodeWatch,
    private readonly recoverySleep: (ms: number) => Promise<void> = defaultRecoverySleep,
  ) {}
  snapshot() {
    return structuredClone(this.current)
  }
  subscribe(listener: (snapshot: ComputerConfigSnapshot) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  async start() {
    if (this.started) return
    this.started = true
    this.stopped = false
    if (this.establishWatcher()) await this.reload()
  }
  async stop() {
    this.stopped = true
    this.retireWatcher()
    this.recoveryWake?.()
    await this.recovery
    await this.loading
    this.started = false
  }
  private establishWatcher(): boolean {
    if (this.stopped) return false
    try {
      let watcher!: ConfigWatcher
      watcher = this.createWatcher(dirname(this.path), (name) => {
        if (this.watcher !== watcher) return
        if (!name || name === basename(this.path)) void this.reload()
      })
      watcher.onError((error) => {
        if (this.watcher !== watcher) return
        this.retireWatcher()
        this.publishInvalid(`watch: ${error.message}`)
        this.scheduleRecovery()
      })
      this.watcher = watcher
      return true
    } catch (error) {
      this.publishInvalid(`watch: ${error instanceof Error ? error.message : String(error)}`)
      this.scheduleRecovery()
      return false
    }
  }
  private retireWatcher() {
    const watcher = this.watcher
    this.watcher = null
    watcher?.close()
  }
  private scheduleRecovery() {
    if (this.recovery || this.stopped) return
    this.recovery = this.recoverWatcher().finally(() => {
      this.recovery = null
    })
  }
  private async recoverWatcher() {
    while (!this.stopped && !this.watcher) {
      await this.waitForRecovery(30_000)
      if (this.stopped) return
      if (this.establishWatcher()) await this.reload()
    }
  }
  private async waitForRecovery(ms: number) {
    let wake!: () => void
    const interrupted = new Promise<void>((resolve) => {
      wake = resolve
    })
    this.recoveryWake = wake
    await Promise.race([this.recoverySleep(ms), interrupted])
    if (this.recoveryWake === wake) this.recoveryWake = null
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
