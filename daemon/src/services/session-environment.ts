import { delimiter } from 'node:path'
import { BIN_DIR } from './exec-utils'

export interface SessionEnvironmentContext {
  wrappersDir: string
  nodeExecutable: string
  daemonPath?: string
}

export function buildSessionEnvironment(
  loginEnv: NodeJS.ProcessEnv,
  context: SessionEnvironmentContext,
): Record<string, string> {
  const env = Object.fromEntries(
    Object.entries(loginEnv).filter((entry): entry is [string, string] => entry[1] !== undefined),
  )

  const wrappersDir = context.wrappersDir
  const loginPath = [
    ...new Set(
      [loginEnv.PATH, context.daemonPath].filter(Boolean).join(delimiter).split(delimiter),
    ),
  ].filter((entry) => entry && entry !== wrappersDir && entry !== BIN_DIR)
  env.PATH = [wrappersDir, BIN_DIR, ...loginPath].join(delimiter)
  env.NODE = context.nodeExecutable
  return env
}

export function installSessionEnvironment(
  target: NodeJS.ProcessEnv,
  sessionEnv: Readonly<Record<string, string>>,
): void {
  for (const key of Object.keys(target)) delete target[key]
  Object.assign(target, sessionEnv)
}
