import { describe, expect, it } from 'vitest'
import { resolveEntryRoute } from '../../src/cli/entry-router'
import { PUBLIC_COMMAND_NAMES } from '../../src/cli/public-command-catalog'

describe('resolveEntryRoute', () => {
  it.each([
    { argv: [] },
    { argv: ['--help'] },
    { argv: ['-h'] },
    { argv: ['--version'] },
    { argv: ['-V'] },
    { argv: ['--json'] },
    { argv: ['--json', '--help'] },
    { argv: ['--help', 'task'] },
    { argv: ['--version', 'task'] },
    { argv: ['unknown-command'] },
    { argv: ['foo', 'task'] },
    { argv: ['--foo', 'task'] },
    { argv: ['--help', '__internal'] },
    { argv: ['--', 'task'] },
  ])('routes root invocation $argv to root-cli', ({ argv }) => {
    expect(resolveEntryRoute(argv)).toEqual({ kind: 'root-cli' })
  })

  it.each(PUBLIC_COMMAND_NAMES)('routes public command %s to its command chunk', (command) => {
    expect(resolveEntryRoute([command, '--help'])).toEqual({ kind: 'public-command', command })
    expect(resolveEntryRoute(['--json', command, '--help'])).toEqual({
      kind: 'public-command',
      command,
    })
    expect(resolveEntryRoute([command, '--json'])).toEqual({ kind: 'public-command', command })
    expect(resolveEntryRoute([command, '--version'])).toEqual({ kind: 'public-command', command })
    expect(resolveEntryRoute([command, 'unknown'])).toEqual({ kind: 'public-command', command })
  })

  it.each([
    { argv: ['__internal'] },
    { argv: ['__internal', '--help'] },
    { argv: ['--json', '__internal', 'worker'] },
    { argv: ['__internal', 'worker-gate'] },
    { argv: ['__internal', 'unknown'] },
  ])('routes non-Guard internal invocation $argv to internal', ({ argv }) => {
    expect(resolveEntryRoute(argv)).toEqual({ kind: 'internal' })
  })

  it.each([
    { argv: ['__internal', 'guard', 'git', '--', 'status'] },
    { argv: ['--json', '__internal', 'guard', 'git', '--', 'status'] },
    { argv: ['__internal', '--json', 'guard', 'git', '--', 'status'] },
    { argv: ['__internal', 'guard', '--json', 'git', '--', 'status'] },
    { argv: ['__internal', 'guard', '--help'] },
    { argv: ['__internal', 'guard'] },
  ])('routes Guard invocation $argv to guard', ({ argv }) => {
    expect(resolveEntryRoute(argv)).toEqual({ kind: 'guard' })
  })
})
