import { describe, expect, it, vi } from 'vitest'
import type { RpcError } from '../../src/errors'
import { createPullRequestExecutionOperations } from '../../src/services/pull-request-execution'

const snapshot = {
  title: 'PR',
  state: 'open' as const,
  author: 'dev',
  is_draft: false,
  head: { label: 'feature', sha: 'abc' },
  base: { label: 'main' },
  updated_at: 1,
  mergeable: true,
  merge_state: 'mergeable' as const,
  merge_conditions: [],
}

describe('pull request execution operations', () => {
  it('runs view in the canonical session workdir and returns transient platform truth', async () => {
    const resolveWorkdir = vi.fn(async () => '/tmp/session-1')
    const command = vi.fn(async () => ({
      succeeded: true,
      exit_code: 0,
      stdout: '{}',
      stderr: '',
      diagnostic: null,
    }))
    const operations = createPullRequestExecutionOperations({
      resolveWorkdir,
      command,
      createRegistry: ({ command: registryCommand }) => ({
        resolve: () => ({
          ref: {} as never,
          adapter: {
            platform: 'github',
            view: async () => {
              await registryCommand('gh', ['pr', 'view'])
              return snapshot
            },
            merge: vi.fn(),
          },
        }),
      }),
    })

    await expect(
      operations.view('session-1', 'https://github.com/acme/repo/pull/7'),
    ).resolves.toEqual(snapshot)
    expect(resolveWorkdir).toHaveBeenCalledWith('session-1')
    expect(command).toHaveBeenCalledWith('gh', ['pr', 'view'], { cwd: '/tmp/session-1' })
  })

  it('returns merge execution and refreshed transient snapshot without an audit writer', async () => {
    const merged = {
      ...snapshot,
      state: 'merged' as const,
      mergeable: false,
      merge_state: 'terminal' as const,
    }
    const adapter = {
      platform: 'github' as const,
      view: vi.fn(async () => merged),
      merge: vi.fn(async () => ({
        succeeded: true,
        exit_code: 0,
        stdout: '',
        stderr: '',
        diagnostic: null,
      })),
    }
    const operations = createPullRequestExecutionOperations({
      resolveWorkdir: async () => '/tmp/session-1',
      command: vi.fn(),
      createRegistry: () => ({ resolve: () => ({ ref: {} as never, adapter }) }),
    })

    await expect(
      operations.merge('session-1', 'https://github.com/acme/repo/pull/7'),
    ).resolves.toEqual({
      outcome: 'merged',
      cli_succeeded: true,
      cli_failure_reason: null,
      snapshot: merged,
      diagnostic: null,
    })
  })

  it('fails closed for unsupported URLs without running a command', async () => {
    const operations = createPullRequestExecutionOperations({
      resolveWorkdir: async () => '/tmp/session-1',
      command: vi.fn(),
      createRegistry: () => ({ resolve: () => null }),
    })

    await expect(operations.view('session-1', 'https://example.com/pr/7')).rejects.toEqual(
      expect.objectContaining<RpcError>({ code: 'UnsupportedPullRequestPlatform' }),
    )
  })
})
