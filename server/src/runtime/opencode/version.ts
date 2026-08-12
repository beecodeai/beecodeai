/** Read the OpenCode CLI version without loading its V2 SDK into the Daemon. */
export async function getOpenCodeVersion(): Promise<string | undefined> {
  try {
    const { exec } = await import('node:child_process')
    const { promisify } = await import('node:util')
    const { stdout } = await promisify(exec)('opencode --version')
    return stdout.trim() || undefined
  } catch {
    return undefined
  }
}
