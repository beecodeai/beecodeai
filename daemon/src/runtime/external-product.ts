import { posix, win32 } from 'node:path'
import { LoginShellCommandError, runLoginShellProcess } from '../services/login-shell'

interface ProductCommandOptions {
  cwd: string
  executable: string
  args: string[]
  resolvedEnv?: Readonly<Record<string, string>>
  timeoutMs: number
  maxOutputBytes: number
  captureStdout: true
  label: string
}

type ProductCommandRunner = (options: ProductCommandOptions) => Promise<Buffer>

export function buildExternalProductInvocation(
  executable: string,
  args: string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): { executable: string; args: string[] } {
  const extension = win32.extname(executable).toLowerCase()
  if (extension === '.bat' || extension === '.cmd') {
    return {
      executable: env.ComSpec ?? env.COMSPEC ?? 'cmd.exe',
      args: ['/d', '/s', '/c', executable, ...args],
    }
  }
  return { executable, args }
}

export interface ExternalProduct {
  executable: string
  version: string
}

interface ResolveExternalProductOptions {
  cwd?: string
  platform?: NodeJS.Platform
  resolvedEnv?: Readonly<Record<string, string>>
  run?: ProductCommandRunner
}

export async function resolveExternalProduct(
  command: string,
  options: ResolveExternalProductOptions = {},
): Promise<ExternalProduct | undefined> {
  const run = options.run ?? runLoginShellProcess
  const cwd = options.cwd ?? process.cwd()
  const platform = options.platform ?? process.platform
  let discovery: Buffer
  try {
    discovery = await run({
      cwd,
      executable: platform === 'win32' ? 'where.exe' : 'which',
      args: [command],
      ...(options.resolvedEnv ? { resolvedEnv: options.resolvedEnv } : {}),
      timeoutMs: 5_000,
      maxOutputBytes: 4_096,
      captureStdout: true,
      label: `${command} executable discovery`,
    })
  } catch (error) {
    if (
      error instanceof LoginShellCommandError &&
      error.kind === 'nonzero_exit' &&
      error.exitCode === 1 &&
      error.signal == null &&
      error.message.startsWith(`${command} executable discovery failed`)
    ) {
      return undefined
    }
    throw error
  }
  const candidates = discovery
    .toString('utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const executable = candidates.find((candidate) => {
    if (platform !== 'win32') return posix.isAbsolute(candidate)
    if (!win32.isAbsolute(candidate)) return false
    return ['.com', '.exe', '.bat', '.cmd'].includes(win32.extname(candidate).toLowerCase())
  })
  if (!executable) return undefined
  const versionInvocation =
    platform === 'win32'
      ? buildExternalProductInvocation(executable, ['--version'], options.resolvedEnv)
      : { executable, args: ['--version'] }
  const version = (
    await run({
      cwd,
      executable: versionInvocation.executable,
      args: versionInvocation.args,
      ...(options.resolvedEnv ? { resolvedEnv: options.resolvedEnv } : {}),
      timeoutMs: 10_000,
      maxOutputBytes: 16_384,
      captureStdout: true,
      label: `${command} version`,
    })
  )
    .toString('utf8')
    .trim()
  if (!version) return undefined
  return { executable, version }
}
