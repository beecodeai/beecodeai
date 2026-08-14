export function runInstallHelper(argv: string[]): Promise<void>
export function waitForDaemonReady(input: {
  baseUrl: string
  computerId: string
  timeoutMs: number
  intervalMs?: number
}): Promise<void>
