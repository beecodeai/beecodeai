import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** Reads the bundled Qwen CLI version without loading the SDK implementation. */
export async function getQwenVersion(): Promise<string | undefined> {
  try {
    const sdkRequire = createRequire(import.meta.url)
    const pkgPath = sdkRequire.resolve('@qwen-code/sdk/package.json')
    const cliPath = `${pkgPath.replace(/\/package\.json$/, '')}/dist/cli/cli.js`
    const { stdout } = await execFileAsync(process.execPath, [cliPath, '--version'])
    return stdout.trim() || undefined
  } catch {
    return undefined
  }
}
