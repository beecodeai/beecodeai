import { posix, win32 } from 'node:path'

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
  env.BEECODEAI_SESSION_CONTEXT = context.sessionContext
  return env
}

/** 回环地址永不经过系统代理；把 127.0.0.1/localhost/::1 并入 NO_PROXY。 */
const LOOPBACK_NO_PROXY = ['127.0.0.1', 'localhost', '::1']

export function mergeLoopbackNoProxy(value: string | undefined): string {
  const entries = new Set(LOOPBACK_NO_PROXY)
  for (const entry of (value ?? '').split(',')) {
    const trimmed = entry.trim()
    if (trimmed) entries.add(trimmed)
  }
  return [...entries].join(',')
}

/** 返回一份把回环并入 NO_PROXY 的运行时环境副本。 */
export function withLoopbackNoProxy(env: Record<string, string>): Record<string, string> {
  const noProxy = mergeLoopbackNoProxy(env.NO_PROXY ?? env.no_proxy)
  return {
    ...env,
    NO_PROXY: noProxy,
    ...(env.no_proxy === undefined ? {} : { no_proxy: noProxy }),
  }
}

export function installSessionEnvironment(
  target: NodeJS.ProcessEnv,
  sessionEnv: Readonly<Record<string, string>>,
): void {
  for (const key of Object.keys(target)) delete target[key]
  Object.assign(target, sessionEnv)
}
