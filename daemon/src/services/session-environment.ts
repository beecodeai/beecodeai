import { delimiter } from 'node:path'
import { BIN_DIR } from './exec-utils'

export interface SessionEnvironmentContext {
  wrappersDir: string
}

export function buildSessionEnvironment(
  loginEnv: NodeJS.ProcessEnv,
  context: SessionEnvironmentContext,
): Record<string, string> {
  const env = sanitizeWorkerEnvironment(loginEnv)

  const wrappersDir = context.wrappersDir
  const loginPath = [...new Set((loginEnv.PATH ?? '').split(delimiter))].filter(
    (entry) => entry && entry !== wrappersDir && entry !== BIN_DIR,
  )
  env.PATH = [wrappersDir, BIN_DIR, ...loginPath].join(delimiter)
  return env
}

export function installSessionEnvironment(
  target: NodeJS.ProcessEnv,
  sessionEnv: Readonly<Record<string, string>>,
): void {
  for (const key of Object.keys(target)) delete target[key]
  Object.assign(target, sessionEnv)
}

export function isWorkerControlEnvironmentKey(key: string): boolean {
  return key.startsWith('BEECODEAI_') || key === 'HOST' || key === 'PORT'
}

export function sanitizeWorkerEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && !isWorkerControlEnvironmentKey(key)) env[key] = value
  }
  return env
}
