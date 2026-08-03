import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export async function getCodexVersion(): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('codex', ['--version'])
    return stdout.match(/(\d+\.\d+\.\d+)/)?.[1]
  } catch {
    return undefined
  }
}
