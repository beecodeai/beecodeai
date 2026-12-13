import { posix, win32 } from 'node:path'

export interface SessionEnvironmentContext {
  wrappersDir: string
  cliBinDir: string
  platform?: NodeJS.Platform
  sessionContext: string
}

/**
 * Agent shell 的 PATH 首位目录：POSIX 是会话 guard wrapper 目录，Windows 是产品 CLI 目录。
 *
 * 不只是 Worker 的 `PATH`：CodeBuddy 的 shell 会先 source 登录 shell 快照，快照里的
 * `export PATH` 会盖掉 Worker `PATH` 的首位，所以 CodeBuddy 还要把同一个目录写进
 * `CODEBUDDY_SHELL_PREPEND_PATH`（它在快照之后置顶）。两处必须取同一个值。
 */
export function sessionLeadingBinDir(
  context: Pick<SessionEnvironmentContext, 'wrappersDir' | 'cliBinDir' | 'platform'>,
): string {
  const platform = context.platform ?? process.platform
  return platform === 'win32' ? context.cliBinDir : context.wrappersDir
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
  const prependDir = sessionLeadingBinDir(context)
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

/**
 * 交给引擎进程的会话环境：Android 上把 `PREFIX` 指向用户前缀，并标记这是 Agent 的 shell 环境。
 *
 * Agent 的 shell 由引擎进程派生，引擎进程的 `PREFIX` 就是 Agent 看到的 `$PREFIX`。
 * Worker 自己是随包核心程序，exec 时兼容层按目标把 `PREFIX` 改回核心，所以引擎默认拿到
 * 核心前缀——Agent 写 `$PREFIX/bin/...` 会落进升级时整棵替换的核心运行时。
 *
 * 外部引擎（glibc 等）的 proot 原样透传 env，`PREFIX` 这一项就够。node 脚本引擎（Pi/DSH 等）
 * exec 链落在核心 node，`PREFIX` 会被改回核心，所以还要 `BEE_AGENT_SHELL=1`：它派生 Agent
 * shell 时，兼容层见到标记才把 PREFIX 保留成用户前缀（bee-prefix.c 的 keepPrefix 分支）。
 *
 * 这里只改「交给引擎的那份」：Worker 自身 `process.env` 保持核心（引擎发现依赖它）。
 * 登录/采集环境走 login-shell 的键白名单，不带这个标记，内部 rc 仍用核心前缀。
 */
export function withAgentShellPrefix(
  env: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
  userPrefix: string | undefined = env.BEE_TERMUX_USER_PREFIX,
): Record<string, string> {
  if (platform !== 'android' || !userPrefix) return env
  return { ...env, PREFIX: userPrefix, BEE_AGENT_SHELL: '1' }
}

export function installSessionEnvironment(
  target: NodeJS.ProcessEnv,
  sessionEnv: Readonly<Record<string, string>>,
): void {
  for (const key of Object.keys(target)) delete target[key]
  Object.assign(target, sessionEnv)
}
