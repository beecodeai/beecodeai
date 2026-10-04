import { execFileAsync } from '../../services/exec-utils'
import { extractSemver } from '../version-utils'
import { findClaudeCodePath } from './path'

/** Return the installed external Claude Code product version. */
export async function getClaudeVersion(): Promise<string | undefined> {
  const executable = await findClaudeCodePath()
  if (!executable) return undefined
  try {
    const { stdout } = await execFileAsync(executable, ['--version'])
    return extractSemver(stdout)
  } catch {
    return undefined
  }
}
