import { execFileAsync } from '../../services/exec-utils'
import { findClaudeCodePath } from './path'

/** Return the installed external Claude Code product version. */
export async function getClaudeVersion(): Promise<string | undefined> {
  const executable = await findClaudeCodePath()
  if (!executable) return undefined
  try {
    const { stdout } = await execFileAsync(executable, ['--version'])
    const version = stdout.trim()
    return version || undefined
  } catch {
    return undefined
  }
}
