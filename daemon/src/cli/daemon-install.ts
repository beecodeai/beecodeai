import { z } from 'zod'
import { parseComputerConfig, parseInstallConfig } from '../../install-support/config-contract.mjs'
import type { ComputerConfig } from '../computer/config'

export interface DaemonInstallInput {
  computerId: number
  serverUrl: string
  enrollmentCode: string
}

export interface DaemonInstallDependencies {
  writeConfig(config: ComputerConfig): Promise<void>
  installService(): Promise<unknown>
  rollbackConfig?(): Promise<void>
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>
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

const enrollSuccess = z
  .object({
    computerId: z.number().int().positive().safe(),
    serverUrl: z.string().url(),
    computerToken: z.string().regex(/^[1-9][0-9]*\.[A-Za-z0-9_-]{43}$/),
  })
  .strict()
const enrollError = z.object({
  code: z.string(),
  message: z.string(),
  data: z.unknown().optional(),
})

export function assertServiceInstallInvocation(
  platform: NodeJS.Platform,
  argsPrefix: string[],
): void {
  if ((platform === 'linux' || platform === 'darwin') && argsPrefix.length > 0) {
    throw new Error(
      'daemon install 仅支持发布包内的 beecodeai 二进制；开发请使用 dev:configure + bun run dev，正式安装请使用平台安装包',
    )
  }
}

export interface InstallEscalation {
  /** 首选的提权重入命令。 */
  sudo: { command: string; args: string[] }
  /** 无 sudo 时的回退命令。 */
  su: { command: string; args: string[] }
}

function shellQuoteArg(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/**
 * 非 root 时计算自提权重入命令；已是 root 或非 POSIX 时返回 null。
 * 命令完整重放当前 invocation（executable + argsPrefix + argv），`--config/--deployment/--port`
 * 与开发入口都原样保留，提权后的进程再走正常安装路径。
 */
export function resolveInstallEscalation(input: {
  platform: NodeJS.Platform
  uid: number
  executable: string
  argsPrefix: readonly string[]
  argv: readonly string[]
}): InstallEscalation | null {
  if (input.platform !== 'linux' && input.platform !== 'darwin') return null
  if (input.uid === 0) return null
  const command = [input.executable, ...input.argsPrefix, ...input.argv]
  return {
    sudo: { command: 'sudo', args: ['--', ...command] },
    su: { command: 'su', args: ['-c', command.map(shellQuoteArg).join(' '), 'root'] },
  }
}

async function enrollComputer(
  input: DaemonInstallInput,
  fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
): Promise<ComputerConfig> {
  const install = parseInstallConfig(input) as DaemonInstallInput
  const response = await fetchImpl(new URL('/api/daemon/computer/enroll', install.serverUrl), {
    method: 'POST',
    redirect: 'error',
    headers: {
      authorization: `Bearer ${install.enrollmentCode}`,
      'content-type': 'application/json',
      'x-request-id': crypto.randomUUID(),
    },
    body: JSON.stringify({ computerId: install.computerId }),
  })
  let raw: unknown
  try {
    raw = await response.json()
  } catch {
    throw new Error(`Enrollment returned invalid JSON (HTTP ${response.status})`)
  }
  if (!response.ok) {
    const error = enrollError.safeParse(raw)
    if (error.success) throw new Error(`${error.data.code}: ${error.data.message}`)
    throw new Error(`Enrollment failed with HTTP ${response.status}`)
  }
  const parsed = enrollSuccess.safeParse(raw)
  if (!parsed.success) throw new Error('Enrollment returned an invalid success response')
  const finalConfig = parseComputerConfig(parsed.data) as ComputerConfig
  if (finalConfig.computerId !== install.computerId || finalConfig.serverUrl !== install.serverUrl)
    throw new Error('Enrollment response identity does not match install config')
  return finalConfig
}

export async function installDaemon(
  input: DaemonInstallInput,
  dependencies: DaemonInstallDependencies,
): Promise<void> {
  const config = await enrollComputer(input, dependencies.fetch ?? fetch)
  await dependencies.writeConfig(config)
  try {
    await dependencies.installService()
  } catch (error) {
    if (!dependencies.rollbackConfig) throw error
    try {
      await dependencies.rollbackConfig()
    } catch (rollbackError) {
      throw mergeInstallRollbackError(error, [rollbackError])
    }
    throw error
  }
}
