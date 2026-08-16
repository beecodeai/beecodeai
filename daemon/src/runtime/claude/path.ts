import { execFileAsync } from '../../services/exec-utils'

/** Resolve the external Claude Code product from the finalized Worker PATH. */
export async function findClaudeCodePath(): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('which', ['claude'])
    const path = stdout.trim()
    return path || undefined
  } catch {
    return undefined
  }
}
