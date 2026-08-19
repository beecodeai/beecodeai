import { spawnDaemonHost } from './daemon-host'

export async function runDaemonHostEntry(executablePath: string, logPath: string): Promise<void> {
  const child = spawnDaemonHost({ executablePath, logPath })
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', () => resolve())
  })
  process.exitCode = child.exitCode ?? 1
}
