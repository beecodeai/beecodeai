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

export function resolveSelfInvocation(): SelfInvocation {
  const override = process.env.BEECODEAI_SELF_EXECUTABLE
  if (override) return { executable: override, argsPrefix: [] }
  if (isCompiledBunExecutable()) return { executable: process.execPath, argsPrefix: [] }

  const current = fileURLToPath(import.meta.url)
  const cliEntry = fileURLToPath(
    new URL(current.endsWith('.ts') ? '../cli/index.ts' : '../cli/index.js', import.meta.url),
  )
  return {
    executable: process.execPath,
    argsPrefix: [...process.execArgv, cliEntry],
  }
}
