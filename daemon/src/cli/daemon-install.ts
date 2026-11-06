import { resolve } from 'node:path'
import { z } from 'zod'
import { parseComputerConfig, parseInstallConfig } from '../../install-support/config-contract.mjs'
import type { ComputerConfig } from '../computer/config'
import { invalidParams, operationFailed } from './runtime'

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

const enrollSuccess = z.object({
  computerToken: z.string().regex(/^[1-9][0-9]*\.[A-Za-z0-9_-]{43}$/),
})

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
    throw invalidParams(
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
  /** 追加到重放命令末尾的显式参数（如 B4 的 --desktop-executable <abs>）。 */
  extraArgv?: readonly string[]
}): InstallEscalation | null {
  if (input.platform !== 'linux' && input.platform !== 'darwin') return null
  if (input.uid === 0) return null
  const command = [input.executable, ...input.argsPrefix, ...input.argv, ...(input.extraArgv ?? [])]
  return {
    sudo: { command: 'sudo', args: ['--', ...command] },
    su: { command: 'su', args: ['-c', command.map(shellQuoteArg).join(' '), 'root'] },
  }
}

/**
 * B4：非 root Linux 安装提权时，sudo/su 默认重置环境，会丢掉 BEECODEAI_DESKTOP_BINARY。
 * 若环境变量有值且调用方未显式传 --desktop-executable，则把它解析成绝对路径并以
 * `--desktop-executable <abs>` 追加到重放 argv，保证提权后来源不被静默换成 adjacent/libexec。
 */
export function resolveDesktopExecutableEscalationArgv(options: {
  desktopExecutableOption: string | undefined
  desktopExecutableEnv: string | undefined
}): string[] {
  if (options.desktopExecutableOption !== undefined) return []
  const envValue = options.desktopExecutableEnv?.trim()
  if (!envValue) return []
  return ['--desktop-executable', resolve(envValue)]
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
    throw operationFailed(`Enrollment returned invalid JSON (HTTP ${response.status})`)
  }
  if (!response.ok) {
    const error = enrollError.safeParse(raw)
    if (error.success) throw operationFailed(`${error.data.code}: ${error.data.message}`)
    throw operationFailed(`Enrollment failed with HTTP ${response.status}`)
  }
  const parsed = enrollSuccess.safeParse(raw)
  if (!parsed.success) throw operationFailed('Enrollment returned an invalid success response')
  // 落盘地址以配置码为准：注册响应只回 token，token 内嵌 computerId 由 parseComputerConfig 机械校验。
  return parseComputerConfig({
    computerId: install.computerId,
    serverUrl: install.serverUrl,
    computerToken: parsed.data.computerToken,
  }) as ComputerConfig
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
