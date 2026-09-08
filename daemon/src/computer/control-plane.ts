import { type ComputerConfig, type ComputerConfigRead, readComputerConfig } from './config'
import { registerComputer } from './register-client'
import {
  RegisterController,
  type RegisterResult,
  type RegisterSnapshot,
} from './register-controller'

export interface ComputerControlPlaneOptions {
  configPath: string
  instanceId: string
  client?: (
    config: ComputerConfig,
    listenPort: number,
    instanceId: string,
    signal: AbortSignal,
  ) => Promise<RegisterResult>
  stopRuntimes: (
    reason: 'computer_deleted' | 'daemon_shutdown',
  ) => Promise<Array<{ id: number; message: string }>>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  random?: () => number
  onRegistered?(daemonUrl: string): void
}
export class ComputerControlPlane {
  private configuration: ComputerConfigRead = { valid: false, issues: ['not started'] }
  private readonly configPath: string
  private readonly controller: RegisterController
  constructor(options: ComputerControlPlaneOptions) {
    this.configPath = options.configPath
    this.controller = new RegisterController({
      getConfig: () => this.configurationSnapshot(),
      client: (config, listenPort, signal) =>
        (options.client ?? registerComputer)(config, listenPort, options.instanceId, signal),
      stopRuntimes: options.stopRuntimes,
      sleep: options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      now: options.now ?? Date.now,
      random: options.random ?? Math.random,
      onRegistered: (daemonUrl) => options.onRegistered?.(daemonUrl),
    })
  }
  async start() {
    this.configuration = await readComputerConfig(this.configPath)
  }
  listenerReady(port: number) {
    this.controller.listenerReady(port)
  }
  markSuperseded() {
    this.controller.markSuperseded()
  }
  markDeleted() {
    return this.controller.markDeleted()
  }
  async stop() {
    await this.controller.stop()
  }
  configurationSnapshot(): ComputerConfigRead {
    return structuredClone(this.configuration)
  }
  snapshot() {
    return projectComputerControlStatus(this.configurationSnapshot(), this.controller.snapshot())
  }
}

export interface PublicComputerConfiguration {
  valid: boolean
  computerId: number | null
  serverUrl: string | null
  issues: string[]
}
export function projectComputerControlStatus(
  configuration: ComputerConfigRead,
  register: RegisterSnapshot,
): { configuration: PublicComputerConfiguration; register: RegisterSnapshot } {
  return {
    configuration: configuration.valid
      ? {
          valid: true,
          computerId: configuration.config.computerId,
          serverUrl: configuration.config.serverUrl,
          issues: [],
        }
      : {
          valid: false,
          computerId: null,
          serverUrl: null,
          issues: [...configuration.issues],
        },
    register: structuredClone(register),
  }
}
