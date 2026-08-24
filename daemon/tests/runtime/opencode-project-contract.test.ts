import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import {
  parseOpenCodeProjectCurrent,
  verifyOpenCodeProjectCurrent,
} from '../../src/runtime/opencode/project-contract'

describe('OpenCode project contract', () => {
  test('accepts a non-global Git project whose worktree contains the session workdir', () => {
    expect(
      parseOpenCodeProjectCurrent(
        { id: 'remote-project', worktree: '/worktree', vcs: 'git' },
        '/worktree/subdir',
      ),
    ).toEqual({ id: 'remote-project', worktree: '/worktree', vcs: 'git' })
  })

  test('rejects global projects even when the API response is otherwise valid', () => {
    expect(() =>
      parseOpenCodeProjectCurrent({ id: 'global', worktree: '/', vcs: undefined }, '/worktree'),
    ).toThrow('OpenCode project isolation is unavailable')
  })

  test('rejects a project whose worktree differs from the session workdir', () => {
    expect(() =>
      parseOpenCodeProjectCurrent(
        { id: 'remote-project', worktree: '/other', vcs: 'git' },
        '/worktree',
      ),
    ).toThrow('OpenCode project isolation is unavailable')
  })

  test('accepts equivalent worktree paths through a filesystem alias', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opencode-project-contract-'))
    const realRoot = join(root, 'real')
    const aliasRoot = join(root, 'alias')
    const realWorkdir = join(realRoot, 'workdir')
    mkdirSync(realWorkdir, { recursive: true })
    symlinkSync(realRoot, aliasRoot, 'dir')

    try {
      await expect(
        verifyOpenCodeProjectCurrent(
          { id: 'local-project', worktree: realWorkdir, vcs: 'git' },
          join(aliasRoot, 'workdir'),
        ),
      ).resolves.toEqual({ id: 'local-project', worktree: realWorkdir, vcs: 'git' })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
