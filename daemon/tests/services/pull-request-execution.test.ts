import { describe, expect, it, vi } from 'vitest'
import type { RpcError } from '../../src/errors'
import type { ResolvedPullRequestUrl } from '../../src/services/pull-request-adapter-types'
import {
  PullRequestCommandError,
  PullRequestUnsupportedFilterError,
} from '../../src/services/pull-request-adapter-types'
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

  it('creates in the Session workdir via the resolved platform adapter', async () => {
    const create = vi.fn(async () => ({ canonicalUrl: 'https://github.com/acme/repo/pull/9' }))
    const operations = createPullRequestExecutionOperations({
      resolveWorkdir: async () => '/tmp/session-1',
      command: vi.fn(),
      createTarget: async (_workdir, overrides) => ({
        host: 'github.com',
        repositoryPath: 'acme/repo',
        platform: 'github' as const,
        head: overrides.head ?? 'feature',
        base: overrides.base ?? 'main',
      }),
      createRegistry: () => ({
        resolve: () => null,
        resolvePlatform: (platform) => ({
          platform,
          view: vi.fn(),
          status: vi.fn(),
          merge: vi.fn(),
          create,
        }),
      }),
    })

    await expect(operations.create(191146, { title: 'Add', draft: false })).resolves.toEqual({
      canonicalUrl: 'https://github.com/acme/repo/pull/9',
    })
    expect(create).toHaveBeenCalledWith({
      host: 'github.com',
      repositoryPath: 'acme/repo',
      title: 'Add',
      base: 'main',
      head: 'feature',
      draft: false,
    })
  })

  it('passes explicit --head/--base overrides through to target resolution', async () => {
    let seen: { head?: string; base?: string } | undefined
    const operations = createPullRequestExecutionOperations({
      resolveWorkdir: async () => '/tmp/session-1',
      command: vi.fn(),
      createTarget: async (_workdir, overrides) => {
        seen = overrides
        return {
          host: 'github.com',
          repositoryPath: 'acme/repo',
          platform: 'github' as const,
          head: overrides.head ?? 'feature',
          base: overrides.base ?? 'main',
        }
      },
      createRegistry: () => ({
        resolve: () => null,
        resolvePlatform: (platform) => ({
          platform,
          view: vi.fn(),
          status: vi.fn(),
          merge: vi.fn(),
          create: async () => ({ canonicalUrl: 'https://github.com/acme/repo/pull/9' }),
        }),
      }),
    })

    await operations.create(191146, {
      title: 'Add',
      head: 'custom-head',
      base: 'custom-base',
      draft: true,
    })
    expect(seen).toEqual({ head: 'custom-head', base: 'custom-base' })
  })

  it('maps create target and command failures to PullRequestCreateFailed', async () => {
    const targetFailure = createPullRequestExecutionOperations({
      resolveWorkdir: async () => '/tmp/session-1',
      command: vi.fn(),
      createTarget: async () => {
        throw new PullRequestCommandError('cannot resolve remote', 'invalid_output')
      },
      createRegistry: () => ({ resolve: () => null, resolvePlatform: () => null }),
    })
    await expect(
      targetFailure.create(191146, { title: 'Add', draft: false }),
    ).rejects.toMatchObject({ code: 'PullRequestCreateFailed' })

    const commandFailure = createPullRequestExecutionOperations({
      resolveWorkdir: async () => '/tmp/session-1',
      command: vi.fn(),
      createTarget: async (_workdir, overrides) => ({
        host: 'github.com',
        repositoryPath: 'acme/repo',
        platform: 'github' as const,
        head: overrides.head ?? 'feature',
        base: overrides.base ?? 'main',
      }),
      createRegistry: () => ({
        resolve: () => null,
        resolvePlatform: (platform) => ({
          platform,
          view: vi.fn(),
          status: vi.fn(),
          merge: vi.fn(),
          create: async () => {
            throw new PullRequestCommandError('boom', 'unauthenticated')
          },
        }),
      }),
    })
    await expect(
      commandFailure.create(191146, { title: 'Add', draft: false }),
    ).rejects.toMatchObject({
      code: 'PullRequestCreateFailed',
      data: { reason: 'unauthenticated', platform: 'github' },
    })
  })

  it('runs list in the session workdir and passes the resolved host to the adapter', async () => {
    const resolveWorkdir = vi.fn(async () => '/tmp/session-1')
    const list = vi.fn(async () => ({ items: [], hasMore: false }))
    const operations = createPullRequestExecutionOperations({
      resolveWorkdir,
      command: vi.fn(),
      resolvePlatform: async (host) => ({ platform: 'github' as const, host }),
      createRegistry: () => ({
        resolve: () => null,
        resolvePlatform: () => ({ platform: 'github' as const, list }) as never,
      }),
    })

    await expect(
      operations.list(191146, {
        host: 'github.com',
        repositoryPath: 'acme/repo',
        state: 'open',
        limit: 30,
      }),
    ).resolves.toEqual({ items: [], hasMore: false })
    expect(resolveWorkdir).toHaveBeenCalledWith(191146)
    expect(list).toHaveBeenCalledWith({
      host: 'github.com',
      repositoryPath: 'acme/repo',
      state: 'open',
      limit: 30,
    })
  })

  it('maps unsupported list filters and platform failures to stable error codes', async () => {
    const unsupported = createPullRequestExecutionOperations({
      resolveWorkdir: async () => '/tmp/session-1',
      command: vi.fn(),
      resolvePlatform: async (host) => ({ platform: 'gitea' as const, host }),
      createRegistry: () => ({
        resolve: () => null,
        resolvePlatform: () =>
          ({
            platform: 'gitea' as const,
            list: async () => {
              throw new PullRequestUnsupportedFilterError('gitea', ['state=merged'])
            },
          }) as never,
      }),
    })
    await expect(
      unsupported.list(1, {
        host: 'gitea.example.test',
        repositoryPath: 'acme/repo',
        state: 'merged',
        limit: 30,
      }),
    ).rejects.toMatchObject({
      code: 'PullRequestFilterUnsupported',
      data: { platform: 'gitea', filters: ['state=merged'] },
    })

    const commandFailure = createPullRequestExecutionOperations({
      resolveWorkdir: async () => '/tmp/session-1',
      command: vi.fn(),
      resolvePlatform: async (host) => ({ platform: 'github' as const, host }),
      createRegistry: () => ({
        resolve: () => null,
        resolvePlatform: () =>
          ({
            platform: 'github' as const,
            list: async () => {
              throw new PullRequestCommandError('boom', 'unauthenticated')
            },
          }) as never,
      }),
    })
    await expect(
      commandFailure.list(1, {
        host: 'github.com',
        repositoryPath: 'acme/repo',
        state: 'open',
        limit: 30,
      }),
    ).rejects.toMatchObject({
      code: 'PullRequestListFailed',
      data: { reason: 'unauthenticated', platform: 'github' },
    })
  })
})
