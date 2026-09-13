/** Pure/local CLI utilities retained outside the per-invocation runtime. */

import { execSync } from 'node:child_process'
import { DEPLOY_ENV, DEPLOY_PORT, DEV_PORT, getEnvSuffixFor } from '../env-config'

const SERVICE_NAME = `beecodeai-daemon${getEnvSuffixFor(DEPLOY_ENV)}`
const DEFAULT_PORT = DEV_PORT

/**
 * Resolve the port for the V6 daemon status check.
 *
 * On Linux, the status command always checks the fixed V6 systemd service
 * (`beecodeai-daemon-v6`) which always listens on DEPLOY_PORT (9690).
 * This is independent of BEECODEAI_ENV, BEECODEAI_PORT, or ExecStart parsing.
 *
 * On other platforms, fall back to BEECODEAI_PORT env var or default port.
 */
export function resolveDaemonPort(env: Readonly<Record<string, string | undefined>>): number {
  // On Linux, always use the fixed deploy port for the V6 daemon service
  if (process.platform === 'linux') return DEPLOY_PORT
  // On other platforms, respect BEECODEAI_PORT env var
  if (env.BEECODEAI_PORT) return parseInt(env.BEECODEAI_PORT, 10)
  return DEFAULT_PORT
}

export function execSudo(cmd: string): void {
  execSync(cmd, { stdio: 'inherit' })
}
