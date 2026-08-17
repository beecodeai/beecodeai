import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { rewriteGuardAliasArgv } from '../../src/cli/guard-alias'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makeAlias(name: string): { argv0: string; context: string } {
  const root = mkdtempSync(join(tmpdir(), 'guard-alias-'))
  roots.push(root)
  const target = join(root, 'beecodeai-real')
  const wrappers = join(root, 'wrappers')
  mkdirSync(wrappers)
  writeFileSync(target, '')
  const argv0 = join(wrappers, name)
  symlinkSync(target, argv0)
  const context = 'encoded-session-context'
  writeFileSync(join(wrappers, '.session-context'), context, { mode: 0o600 })
  return { argv0, context }
}

describe('rewriteGuardAliasArgv', () => {
  it('injects session context for the beecodeai alias', () => {
    const { argv0, context } = makeAlias('beecodeai')
    expect(rewriteGuardAliasArgv(['bun', '/$bunfs/root/app', 'task', 'get'], argv0)).toEqual([
      'bun',
      '/$bunfs/root/app',
      '--session-context',
      context,
      'task',
      'get',
    ])
  })

  it('routes tool aliases through the shared internal guard executor', () => {
    const { argv0, context } = makeAlias('git')
    expect(rewriteGuardAliasArgv(['bun', '/$bunfs/root/app', 'status'], argv0)).toEqual([
      'bun',
      '/$bunfs/root/app',
      '--session-context',
      context,
      '__internal',
      'guard-exec',
      'git',
      '--wrappers-dir',
      join(argv0, '..'),
      '--',
      'status',
    ])
  })

  it('fails closed when a controlled alias loses its session context', () => {
    const { argv0 } = makeAlias('git')
    unlinkSync(join(argv0, '..', '.session-context'))

    expect(() => rewriteGuardAliasArgv(['bun', '/$bunfs/root/app', 'status'], argv0)).toThrow()
  })

  it('leaves a normal executable invocation unchanged', () => {
    const argv = ['node', '/repo/src/cli/index.ts', 'task', 'get']
    expect(rewriteGuardAliasArgv(argv, '/usr/local/bin/beecodeai')).toBe(argv)
  })

  it('ignores unknown aliases even when a context file exists', () => {
    const { argv0 } = makeAlias('unknown')
    const argv = ['bun', '/$bunfs/root/app', '--version']
    expect(basename(argv0)).toBe('unknown')
    expect(rewriteGuardAliasArgv(argv, argv0)).toBe(argv)
  })
})
