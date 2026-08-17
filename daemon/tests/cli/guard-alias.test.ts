import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveGuardAliasInvocation } from '../../src/cli/guard-alias'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makeAlias(name: string): { argv0: string; context: string } {
  const root = mkdtempSync(join(tmpdir(), 'guard-alias-'))
  roots.push(root)
  const target = process.execPath
  const wrappers = join(root, 'wrappers')
  mkdirSync(wrappers)
  const argv0 = join(wrappers, name)
  symlinkSync(target, argv0)
  const context = 'encoded-session-context'
  writeFileSync(join(wrappers, '.session-context'), context, { mode: 0o600 })
  return { argv0, context }
}

describe('resolveGuardAliasInvocation', () => {
  it('injects session context for the beecodeai alias', () => {
    const { argv0, context } = makeAlias('beecodeai')
    expect(resolveGuardAliasInvocation(['bun', '/$bunfs/root/app', 'task', 'get'], argv0)).toEqual({
      kind: 'cli',
      argv: ['bun', '/$bunfs/root/app', '--session-context', context, 'task', 'get'],
    })
  })

  it('resolves a command-name alias from PATH before injecting session context', () => {
    const { argv0, context } = makeAlias('beecodeai')
    const originalPath = process.env.PATH
    process.env.PATH = `${dirname(argv0)}:${originalPath ?? ''}`
    try {
      expect(
        resolveGuardAliasInvocation(['bun', '/$bunfs/root/app', 'comment', 'create'], 'beecodeai'),
      ).toEqual({
        kind: 'cli',
        argv: ['bun', '/$bunfs/root/app', '--session-context', context, 'comment', 'create'],
      })
    } finally {
      process.env.PATH = originalPath
    }
  })

  it('returns tool aliases before Commander while preserving exact option argv', () => {
    const { argv0, context } = makeAlias('git')
    expect(
      resolveGuardAliasInvocation(
        ['bun', '/$bunfs/root/app', 'push', '--force-with-lease', 'origin', 'feature/x'],
        argv0,
      ),
    ).toEqual({
      kind: 'tool',
      context,
      tool: 'git',
      wrappersDir: dirname(argv0),
      argv: ['push', '--force-with-lease', 'origin', 'feature/x'],
    })
  })

  it('fails closed when a controlled alias loses its session context', () => {
    const { argv0 } = makeAlias('git')
    unlinkSync(join(argv0, '..', '.session-context'))

    expect(() =>
      resolveGuardAliasInvocation(['bun', '/$bunfs/root/app', 'status'], argv0),
    ).toThrow()
  })

  it('ignores a command-name symlink that does not target this executable', () => {
    const root = mkdtempSync(join(tmpdir(), 'guard-alias-foreign-'))
    roots.push(root)
    const foreign = join(root, 'foreign')
    const wrappers = join(root, 'wrappers')
    mkdirSync(wrappers)
    writeFileSync(foreign, '')
    chmodSync(foreign, 0o755)
    symlinkSync(foreign, join(wrappers, 'beecodeai'))
    writeFileSync(join(wrappers, '.session-context'), 'untrusted-context', { mode: 0o600 })
    const originalPath = process.env.PATH
    process.env.PATH = `${wrappers}:${originalPath ?? ''}`
    const argv = ['bun', '/$bunfs/root/app', 'comment', 'create']
    try {
      expect(resolveGuardAliasInvocation(argv, 'beecodeai')).toEqual({ kind: 'cli', argv })
    } finally {
      process.env.PATH = originalPath
    }
  })

  it('leaves a normal executable invocation unchanged', () => {
    const argv = ['node', '/repo/src/cli/index.ts', 'task', 'get']
    expect(resolveGuardAliasInvocation(argv, '/usr/local/bin/beecodeai')).toEqual({
      kind: 'cli',
      argv,
    })
  })

  it('ignores unknown aliases even when a context file exists', () => {
    const { argv0 } = makeAlias('unknown')
    const argv = ['bun', '/$bunfs/root/app', '--version']
    expect(basename(argv0)).toBe('unknown')
    expect(resolveGuardAliasInvocation(argv, argv0)).toEqual({ kind: 'cli', argv })
  })
})
