import { parseComputerConfig } from '../../install-support/config-contract.mjs'
import type { ComputerConfig } from '../computer/config'

export interface DaemonInstallInput {
  computerId: number
  serverUrl: string
}

export interface DaemonInstallDependencies {
  writeConfig(config: ComputerConfig): Promise<void>
  installService(): Promise<unknown>
}

export async function installDaemon(
  input: DaemonInstallInput,
  dependencies: DaemonInstallDependencies,
): Promise<void> {
  const config = parseComputerConfig(input) as ComputerConfig
  await dependencies.writeConfig(config)
  await dependencies.installService()
}
