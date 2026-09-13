/** Pure/local CLI utilities retained outside the per-invocation runtime. */

import { execSync } from 'node:child_process'
import { DEPLOY_ENV, DEPLOY_PORT, DEV_PORT, getEnv, getEnvSuffixFor } from '../env-config'

const SERVICE_NAME = `beecodeai-daemon${getEnvSuffixFor(DEPLOY_ENV)}`
const DEFAULT_PORT = DEV_PORT

export function parsePortFromExecStart(execStart: string): number | null {
  if (!execStart) return null
  const match = execStart.match(/--port[=\s]+(\d+)/)
  return match ? parseInt(match[1], 10) : null
}

export function resolveServicePort(platform: NodeJS.Platform = process.platform): number | null {
  if (platform !== 'linux') return null
  try {
    return parsePortFromExecStart(
      execSync(`systemctl show -p ExecStart --value ${SERVICE_NAME}`, { encoding: 'utf8' }).trim(),
    )
  } catch {
    return null
  }
}

export function resolveDaemonPort(env: Readonly<Record<string, string | undefined>>): number {
  // In deploy environment, always use the fixed deploy port regardless of BEECODEAI_PORT
  // This ensures status checks always query the V6 daemon, not the caller's override
  const currentEnv = (env.BEECODEAI_ENV || process.env.BEECODEAI_ENV || 'dev').toLowerCase()
  if (currentEnv === DEPLOY_ENV) return DEPLOY_PORT
  if (env.BEECODEAI_PORT) return parseInt(env.BEECODEAI_PORT, 10)
  return resolveServicePort() ?? DEFAULT_PORT
}

export function execSudo(cmd: string): void {
  execSync(cmd, { stdio: 'inherit' })
}
