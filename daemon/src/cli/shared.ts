/** Pure/local CLI utilities retained outside the per-invocation runtime. */

import { execSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { DEPLOY_PORT, DEV_PORT, getDeployment, linuxServiceName } from '../env-config'

const DEFAULT_PORT = DEV_PORT

/**
 * Resolve the port for the current deployment's daemon status check.
 *
 * Order: explicit BEECODEAI_PORT, then the deployment's systemd unit
 * (`Environment=BEECODEAI_PORT=...`), then the compiled DEPLOY_PORT.
 * The deployment is derived from the running binary path (getDeployment),
 * so each per-deployment binary targets its own service without env vars.
 */
export function resolveDaemonPort(
  env: Readonly<Record<string, string | undefined>>,
  deployment: string = getDeployment(env),
): number {
  const explicit = env.BEECODEAI_PORT
  if (explicit) {
    const parsed = Number.parseInt(explicit, 10)
    if (Number.isInteger(parsed) && parsed > 0) return parsed
  }
  if (process.platform === 'linux') {
    const fromUnit = readDeploymentUnitPort(deployment)
    if (fromUnit !== undefined) return fromUnit
    return DEPLOY_PORT
  }
  return DEFAULT_PORT
}

function readDeploymentUnitPort(deployment: string): number | undefined {
  const unitPath = `/etc/systemd/system/${linuxServiceName(deployment)}.service`
  if (!existsSync(unitPath)) return undefined
  const match = /^Environment=BEECODEAI_PORT=(\d+)$/m.exec(readFileSync(unitPath, 'utf8'))
  if (!match) return undefined
  const parsed = Number(match[1])
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}

export function execSudo(cmd: string): void {
  execSync(cmd, { stdio: 'inherit' })
}
