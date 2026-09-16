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

export function resolveSelfInvocation(): SelfInvocation {
  const override = process.env.BEECODEAI_SELF_EXECUTABLE
  if (override) return { executable: override, argsPrefix: [] }
  if (isCompiledBunExecutable()) return { executable: process.execPath, argsPrefix: [] }

  const current = fileURLToPath(import.meta.url)
  const cliEntry = fileURLToPath(
    new URL(current.endsWith('.ts') ? '../cli/index.ts' : '../cli/index.js', import.meta.url),
  )
  const bunMain = typeof Bun !== 'undefined' ? Bun.main : ''
  return {
    executable: process.execPath,
    argsPrefix: isEvalInvocation(process.execArgv, bunMain)
      ? [cliEntry]
      : [...process.execArgv, cliEntry],
  }
}
