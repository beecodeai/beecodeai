import { fileURLToPath } from 'node:url'

export interface SelfInvocation {
  executable: string
  argsPrefix: string[]
}

export function isCompiledBunMain(main: string): boolean {
  const normalized = main.replaceAll('\\', '/')
  return normalized.startsWith('/$bunfs/') || /^[A-Za-z]:\/~BUN\//i.test(normalized)
}

function isCompiledBunExecutable(): boolean {
  return typeof Bun !== 'undefined' && isCompiledBunMain(Bun.main)
}

/**
 * `bun -e <code>` / `bun --eval <code>` 会把 eval 程序本身放进 `process.execArgv`
 * （实测 `['-e', '<code>']`）。若把它拼进 argsPrefix，重新执行时 Bun 会再次执行
 * eval 代码而不是 CLI 入口，调用方（如分片 runner）会递归 spawn 自己。
 */
export function isEvalInvocation(execArgv: readonly string[], bunMain: string): boolean {
  return execArgv.includes('-e') || execArgv.includes('--eval') || bunMain.endsWith('[eval]')
}

/**
 * Android 上 daemon 跑在 ART 受管进程里的 libbun 上：process.execPath 是系统的
 * app_process64，不是 launcher，直接 spawn 会把 App 自己拉起来。宿主（BunHost）注入
 * BEECODEAI_SELF_EXEC 指向真正的 launcher，入口用 Bun.main（真实 bundle 路径）。
 *
 * 这个分支只在「Android + 有 Bun.main」时成立：桌面/CLI 的 Android 目标没有 Bun 全局。
 */
export function embeddedAndroidInvocation(
  bunMain: string,
  platform: string = process.platform,
  selfExec: string | undefined = process.env.BEECODEAI_SELF_EXEC,
  execPath: string = process.execPath,
): SelfInvocation | null {
  if (platform !== 'android' || bunMain.length === 0) return null
  const executable = selfExec && selfExec.length > 0 ? selfExec : execPath
  return { executable, argsPrefix: [bunMain] }
}

export function resolveSelfInvocation(): SelfInvocation {
  if (isCompiledBunExecutable()) return { executable: process.execPath, argsPrefix: [] }

  const bunMain = typeof Bun !== 'undefined' ? Bun.main : ''
  const embedded = embeddedAndroidInvocation(bunMain)
  if (embedded) return embedded

  const current = fileURLToPath(import.meta.url)
  const cliEntry = fileURLToPath(
    new URL(current.endsWith('.ts') ? '../cli/index.ts' : '../cli/index.js', import.meta.url),
  )
  return {
    executable: process.execPath,
    argsPrefix: isEvalInvocation(process.execArgv, bunMain)
      ? [cliEntry]
      : [...process.execArgv, cliEntry],
  }
}
