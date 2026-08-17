import { lstatSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

const TOOL_ALIASES = new Set(['git', 'gh', 'glab', 'mcporter'])
const SESSION_CONTEXT_FILE = '.session-context'

export function rewriteGuardAliasArgv(argv: string[], argv0: string): string[] {
  const alias = basename(argv0)
  if (alias !== 'beecodeai' && !TOOL_ALIASES.has(alias)) return argv

  try {
    if (!lstatSync(argv0).isSymbolicLink()) return argv
  } catch {
    return argv
  }

  const wrappersDir = dirname(argv0)
  const context = readFileSync(join(wrappersDir, SESSION_CONTEXT_FILE), 'utf8')
  const originalArgs = argv.slice(2)
  if (alias === 'beecodeai') {
    return [argv[0], argv[1], '--session-context', context, ...originalArgs]
  }
  return [
    argv[0],
    argv[1],
    '--session-context',
    context,
    '__internal',
    'guard-exec',
    alias,
    '--wrappers-dir',
    wrappersDir,
    '--',
    ...originalArgs,
  ]
}
