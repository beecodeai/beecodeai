import { describe, expect, test } from 'vitest'
import { parseOpenCodeProjectCurrent } from '../../src/runtime/opencode/project-contract'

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
})
