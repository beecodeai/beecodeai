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

export function assertServiceInstallInvocation(
  platform: NodeJS.Platform,
  argsPrefix: string[],
): void {
  if ((platform === 'linux' || platform === 'darwin') && argsPrefix.length > 0) {
    throw new Error(
      'daemon install 仅支持发布包单文件；开发请使用 dev:configure + npm run dev，正式安装请使用发布包 install.sh/install.ps1',
    )
  }
}

export async function installDaemon(
  input: DaemonInstallInput,
  dependencies: DaemonInstallDependencies,
): Promise<void> {
  const config = parseComputerConfig(input) as ComputerConfig
  await dependencies.writeConfig(config)
  await dependencies.installService()
}
