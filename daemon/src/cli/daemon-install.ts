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

export function mergeInstallRollbackError(
  original: unknown,
  rollbackErrors: readonly unknown[],
): Error {
  const originalError = original instanceof Error ? original : new Error(String(original))
  if (rollbackErrors.length === 0) return originalError
  const details = rollbackErrors
    .map((error) => (error instanceof Error ? error.message : String(error)))
    .join('; ')
  return new AggregateError(
    [originalError, ...rollbackErrors],
    `${originalError.message}; rollback failed: ${details}`,
  )
}

export function assertServiceInstallInvocation(
  platform: NodeJS.Platform,
  argsPrefix: string[],
): void {
  if ((platform === 'linux' || platform === 'darwin') && argsPrefix.length > 0) {
    throw new Error(
      'daemon install 仅支持发布包 install.sh/install.ps1；开发请使用 dev:configure + bun run dev，正式安装请使用平台安装包',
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
