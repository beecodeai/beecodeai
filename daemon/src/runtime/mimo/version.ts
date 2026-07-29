/** Read MiMo CLI metadata without loading any V1 SDK or server implementation in the daemon. */
export async function getMimoVersion(): Promise<string | undefined> {
  try {
    const { exec } = await import('node:child_process')
    const { promisify } = await import('node:util')
    const execAsync = promisify(exec)
    const { stdout } = await execAsync('mimo --version')
    return stdout.trim() || undefined
  } catch {
    return undefined
  }
}
