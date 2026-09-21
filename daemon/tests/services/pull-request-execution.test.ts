import { describe, expect, it, vi } from 'vitest'
import type { RpcError } from '../../src/errors'
import type { ResolvedPullRequestUrl } from '../../src/services/pull-request-adapter-types'
import { createPullRequestExecutionOperations } from '../../src/services/pull-request-execution'

const snapshot = {
  title: 'PR',
  state: 'open' as const,
  author: 'dev',
  isDraft: false,
  head: { label: 'feature', sha: 'abc' },
  base: { label: 'main' },
  updatedAt: 1,
  mergeable: true,
  mergeState: 'mergeable' as const,
  mergeConditions: [],
  changeSummary: {
    status: 'available' as const,
    commitCount: 2,
    changedFileCount: 5,
    deletedFileCount: 1,
    addedLineCount: 72,
    deletedLineCount: 9,
    lowerBoundFields: [],
  },
}

const ref: ResolvedPullRequestUrl = {
  platform: 'github',
  host: 'github.com',
  repositoryPath: 'acme/repo',
  number: 7,
  canonicalUrl: 'https://github.com/acme/repo/pull/7',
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

    await expect(operations.view(191146, ref)).resolves.toEqual(snapshot)
    expect(resolveWorkdir).toHaveBeenCalledWith(191146)
    expect(command).toHaveBeenCalledWith('gh', ['pr', 'view'], { cwd: '/tmp/session-1' })
  })

  it('runs status in the canonical session workdir with a single lightweight call', async () => {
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
            status: async () => {
              await registryCommand('gh', ['pr', 'view', '--json', 'state,baseRefName'])
              return { state: 'open', base: { label: 'main' } }
            },
            view: vi.fn(),
            merge: vi.fn(),
          },
        }),
      }),
    })

    await expect(operations.status(191146, ref)).resolves.toEqual({
      state: 'open',
      base: { label: 'main' },
    })
    expect(resolveWorkdir).toHaveBeenCalledWith(191146)
    expect(command).toHaveBeenCalledWith('gh', ['pr', 'view', '--json', 'state,baseRefName'], {
      cwd: '/tmp/session-1',
    })
  })

  it('runs global view without resolving a Session workdir', async () => {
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

    await expect(operations.viewGlobal(ref)).resolves.toEqual(snapshot)
    expect(resolveWorkdir).not.toHaveBeenCalled()
    expect(command).toHaveBeenCalledWith('gh', ['pr', 'view'])
  })

  it('returns merge execution and refreshed transient snapshot without an audit writer', async () => {
    const merged = {
      ...snapshot,
      state: 'merged' as const,
      mergeable: false,
      mergeState: 'terminal' as const,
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

    await expect(operations.merge(191146, ref)).resolves.toEqual({
      outcome: 'merged',
      cliSucceeded: true,
      cliFailureReason: null,
      snapshot: merged,
      diagnostic: null,
    })
  })

  it.each(['session', 'global'] as const)(
    'reports OutcomeUnknown when a successful %s merge cannot refresh platform state',
    async (mode) => {
      const adapter = {
        platform: 'github' as const,
        view: vi.fn(async () => {
          throw new Error('view network failed')
        }),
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

      const result =
        mode === 'session' ? operations.merge(191146, ref) : operations.mergeGlobal(ref)
      await expect(result).rejects.toEqual(
        expect.objectContaining<RpcError>({ code: 'OutcomeUnknown' }),
      )
    },
  )

  it('fails closed when the platform has no adapter without running a command', async () => {
    const operations = createPullRequestExecutionOperations({
      resolveWorkdir: async () => '/tmp/session-1',
      command: vi.fn(),
      createRegistry: () => ({ resolve: () => null }),
    })

    await expect(operations.view(191146, ref)).rejects.toEqual(
      expect.objectContaining<RpcError>({ code: 'UnsupportedPullRequestPlatform' }),
    )
  })
})
