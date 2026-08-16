export function runInstallHelper(argv: string[]): Promise<void>
export function waitForDaemonReady(input: {
  baseUrl: string
  computerId: number
  timeoutMs: number
  intervalMs?: number
}): Promise<void>
