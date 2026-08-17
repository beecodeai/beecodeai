import { accessSync, constants, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { basename, delimiter, dirname, join } from 'node:path'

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

function resolveInvocationPath(argv0: string): string {
  if (dirname(argv0) !== '.') return argv0
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    const candidate = join(directory, argv0)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // Match shell PATH lookup by continuing past missing or non-executable entries.
    }
  }
  return argv0
}

export function resolveGuardAliasInvocation(argv: string[], argv0: string): GuardAliasInvocation {
  const alias = basename(argv0)
  if (alias !== 'beecodeai' && !TOOL_ALIASES.has(alias as GuardAliasTool)) {
    return { kind: 'cli', argv }
  }

  const invocationPath = resolveInvocationPath(argv0)
  try {
    if (!lstatSync(invocationPath).isSymbolicLink()) return { kind: 'cli', argv }
    if (realpathSync(invocationPath) !== realpathSync(process.execPath))
      return { kind: 'cli', argv }
  } catch {
    return { kind: 'cli', argv }
  }

  const wrappersDir = dirname(invocationPath)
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
