import { posix, win32 } from 'node:path'

const SESSION_BASH_ENV_FILENAME = '.beecodeai-bash-env'

export interface SessionEnvironmentContext {
  wrappersDir: string
  cliBinDir: string
  platform?: NodeJS.Platform
  sessionContext: string
}

export function buildSessionEnvironment(
  loginEnv: NodeJS.ProcessEnv,
  context: SessionEnvironmentContext,
): Record<string, string> {
  const env = Object.fromEntries(
    Object.entries(loginEnv).filter((entry): entry is [string, string] => entry[1] !== undefined),
  )
  const platform = context.platform ?? process.platform
  const pathDelimiter = platform === 'win32' ? win32.delimiter : posix.delimiter
  const prependDir = platform === 'win32' ? context.cliBinDir : context.wrappersDir
  const seen = new Set<string>()
  const pathEntries = [prependDir, ...(loginEnv.PATH ?? '').split(pathDelimiter)].filter(
    (entry) => {
      if (!entry) return false
      const key = platform === 'win32' ? entry.toLowerCase() : entry
      if (seen.has(key)) return false
      seen.add(key)
      return true
    },
  )

  env.PATH = pathEntries.join(pathDelimiter)
  if (platform !== 'win32') {
    env.BASH_ENV = posix.join(context.wrappersDir, SESSION_BASH_ENV_FILENAME)
  }
  env.BEECODEAI_SESSION_CONTEXT = context.sessionContext
  return env
}

export function installSessionEnvironment(
  target: NodeJS.ProcessEnv,
  sessionEnv: Readonly<Record<string, string>>,
): void {
  for (const key of Object.keys(target)) delete target[key]
  Object.assign(target, sessionEnv)
}
