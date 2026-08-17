import { runLoginShellProcess } from '../services/login-shell'

interface ProductCommandOptions {
  cwd: string
  executable: string
  args: string[]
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

export async function resolveExternalProduct(
  command: string,
  run: ProductCommandRunner = runLoginShellProcess,
): Promise<ExternalProduct | undefined> {
  try {
    const executable = (
      await run({
        cwd: process.cwd(),
        executable: 'which',
        args: [command],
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
        cwd: process.cwd(),
        executable,
        args: ['--version'],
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
