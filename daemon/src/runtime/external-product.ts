import { runLoginShellProcess } from '../services/login-shell'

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

export interface ExternalProduct {
  executable: string
  version: string
}

interface ResolveExternalProductOptions {
  cwd?: string
  resolvedEnv?: Readonly<Record<string, string>>
  run?: ProductCommandRunner
}

export async function resolveExternalProduct(
  command: string,
  options: ResolveExternalProductOptions = {},
): Promise<ExternalProduct | undefined> {
  const run = options.run ?? runLoginShellProcess
  const cwd = options.cwd ?? process.cwd()
  try {
    const executable = (
      await run({
        cwd,
        executable: 'which',
        args: [command],
        ...(options.resolvedEnv ? { resolvedEnv: options.resolvedEnv } : {}),
        timeoutMs: 5_000,
        maxOutputBytes: 4_096,
        captureStdout: true,
        label: `${command} executable discovery`,
      })
    )
      .toString('utf8')
      .trim()
    if (!executable.startsWith('/')) return undefined
    const version = (
      await run({
        cwd,
        executable,
        args: ['--version'],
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
  } catch {
    return undefined
  }
}
