import type { ComputerConfig } from './config'
import { type ComputerConfigSnapshot, ComputerConfigStore } from './config-store'
import { registerComputer } from './register-client'
import {
  RegisterController,
  type RegisterResult,
  type RegisterSnapshot,
} from './register-controller'

export interface ComputerControlPlaneOptions {
  configPath: string
  client?: (config: ComputerConfig, signal: AbortSignal) => Promise<RegisterResult>
  stopRuntimes: (
    reason: 'computer_deleted' | 'daemon_shutdown',
  ) => Promise<Array<{ id: string; message: string }>>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  random?: () => number
}
export class ComputerControlPlane {
  readonly store: ComputerConfigStore
  private readonly controller: RegisterController
  private unsubscribe: (() => void) | null = null
  constructor(options: ComputerControlPlaneOptions) {
    this.store = new ComputerConfigStore(options.configPath)
    this.controller = new RegisterController({
      getConfig: () => this.store.snapshot(),
      client: options.client ?? registerComputer,
      stopRuntimes: options.stopRuntimes,
      sleep: options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      now: options.now ?? Date.now,
      random: options.random ?? Math.random,
    })
  }
  async start() {
    await this.store.start()
    this.unsubscribe = this.store.subscribe(() => this.controller.configurationChanged())
  }
  listenerReady(port: number) {
    this.controller.listenerReady(port)
  }
  async stop() {
    this.unsubscribe?.()
    this.unsubscribe = null
    await this.controller.stop()
    await this.store.stop()
  }
  snapshot(): { configuration: ComputerConfigSnapshot; register: RegisterSnapshot } {
    return { configuration: this.store.snapshot(), register: this.controller.snapshot() }
  }
}
