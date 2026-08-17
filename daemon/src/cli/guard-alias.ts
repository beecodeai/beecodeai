import { lstatSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

export type GuardAliasTool = 'git' | 'gh' | 'glab' | 'mcporter'

export type GuardAliasInvocation =
  | { kind: 'cli'; argv: string[] }
  | {
      kind: 'tool'
      context: string
      tool: GuardAliasTool
      wrappersDir: string
      argv: string[]
    }

const TOOL_ALIASES = new Set<GuardAliasTool>(['git', 'gh', 'glab', 'mcporter'])
const SESSION_CONTEXT_FILE = '.session-context'

export function resolveGuardAliasInvocation(argv: string[], argv0: string): GuardAliasInvocation {
  const alias = basename(argv0)
  if (alias !== 'beecodeai' && !TOOL_ALIASES.has(alias as GuardAliasTool)) {
    return { kind: 'cli', argv }
  }

  try {
    if (!lstatSync(argv0).isSymbolicLink()) return { kind: 'cli', argv }
  } catch {
    return { kind: 'cli', argv }
  }

  const wrappersDir = dirname(argv0)
  const context = readFileSync(join(wrappersDir, SESSION_CONTEXT_FILE), 'utf8')
  const originalArgs = argv.slice(2)
  if (alias === 'beecodeai') {
    return {
      kind: 'cli',
      argv: [argv[0], argv[1], '--session-context', context, ...originalArgs],
    }
  }
  return {
    kind: 'tool',
    context,
    tool: alias as GuardAliasTool,
    wrappersDir,
    argv: originalArgs,
  }
}
