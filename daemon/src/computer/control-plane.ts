import type { ComputerConfig } from './config'
import { type ComputerConfigSnapshot, ComputerConfigStore, type WatchFactory } from './config-store'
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
  createConfigWatcher?: WatchFactory
  configWatcherRecoverySleep?: (ms: number) => Promise<void>
  onRegistered?(): void
}
export class ComputerControlPlane {
  readonly store: ComputerConfigStore
  private readonly controller: RegisterController
  private unsubscribe: (() => void) | null = null
  constructor(options: ComputerControlPlaneOptions) {
    this.store = new ComputerConfigStore(
      options.configPath,
      options.createConfigWatcher,
      options.configWatcherRecoverySleep,
    )
    this.controller = new RegisterController({
      getConfig: () => this.store.snapshot(),
      client: options.client ?? registerComputer,
      stopRuntimes: options.stopRuntimes,
      sleep: options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      now: options.now ?? Date.now,
      random: options.random ?? Math.random,
      onState: (state) => {
        if (state.state === 'registered') options.onRegistered?.()
      },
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
  snapshot() {
    return projectComputerControlStatus(this.store.snapshot(), this.controller.snapshot())
  }
}

export interface PublicComputerConfiguration {
  generation: number
  valid: boolean
  computer_id: string | null
  server_url: string | null
  listen_port: number | null
  advertise_endpoint: string | null
  issues: string[]
}
export function projectComputerControlStatus(
  configuration: ComputerConfigSnapshot,
  register: RegisterSnapshot,
): { configuration: PublicComputerConfiguration; register: RegisterSnapshot } {
  return {
    configuration: configuration.valid
      ? {
          generation: configuration.generation,
          valid: true,
          computer_id: configuration.config.computer_id,
          server_url: configuration.config.server_url,
          listen_port: configuration.config.listen_port,
          advertise_endpoint: configuration.config.advertise_endpoint ?? null,
          issues: [],
        }
      : {
          generation: configuration.generation,
          valid: false,
          computer_id: null,
          server_url: null,
          listen_port: null,
          advertise_endpoint: null,
          issues: [...configuration.issues],
        },
    register: structuredClone(register),
  }
}
