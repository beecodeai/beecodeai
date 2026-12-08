import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { RpcError } from '../../src/errors'
import { getLoginEnvironment } from '../../src/services/login-shell'
import type {
  PullRequestCommand,
  ResolvedPullRequestUrl,
} from '../../src/services/pull-request-adapter-types'
import {
  PullRequestCommandError,
  PullRequestUnsupportedFilterError,
} from '../../src/services/pull-request-adapter-types'
import {
  createPullRequestExecutionOperations,
  type PullRequestExecutionDependencies,
} from '../../src/services/pull-request-execution'

const snapshot = {
  title: 'PR',
  body: 'PR body',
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
      anchor: async () => ({ envHost: '', tokenHost: 'github.com' }),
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
      anchor: async () => ({ envHost: '', tokenHost: 'github.com' }),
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
      anchor: async () => ({ envHost: '', tokenHost: 'github.com' }),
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
      anchor: async () => ({ envHost: '', tokenHost: 'github.com' }),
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
        anchor: async () => ({ envHost: '', tokenHost: 'github.com' }),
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
      anchor: async () => ({ envHost: '', tokenHost: 'github.com' }),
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
      anchor: async () => ({ envHost: '', tokenHost: 'github.com' }),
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
      anchor: async () => ({ envHost: '', tokenHost: 'github.com' }),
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

  it('creates an explicit cross-repo target without resolving it from the workdir repo', async () => {
    const create = vi.fn(async () => ({ canonicalUrl: 'https://github.com/acme/other/pull/9' }))
    const resolvePlatform = vi.fn(async (host: string) => ({ platform: 'github' as const, host }))
    const createTarget = vi.fn(async () => {
      throw new Error('must not resolve the target from the workdir repo')
    })
    const anchor = vi.fn(async () => ({ envHost: '', tokenHost: 'github.com' }))
    const operations = createPullRequestExecutionOperations({
      anchor,
      resolveWorkdir: async () => '/tmp/session-1',
      command: vi.fn(),
      resolvePlatform,
      createTarget,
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

    await expect(
      operations.create(191146, {
        title: 'Add',
        draft: false,
        head: 'feature',
        base: 'main',
        target: { host: 'github.com', repositoryPath: 'acme/other' },
      }),
    ).resolves.toEqual({ canonicalUrl: 'https://github.com/acme/other/pull/9' })
    expect(createTarget).not.toHaveBeenCalled()
    expect(anchor).toHaveBeenCalledWith('/tmp/session-1')
    expect(resolvePlatform).toHaveBeenCalledWith('github.com', '/tmp/session-1')
    expect(create).toHaveBeenCalledWith({
      host: 'github.com',
      repositoryPath: 'acme/other',
      title: 'Add',
      base: 'main',
      head: 'feature',
      draft: false,
    })
  })

  it('maps create target and command failures to PullRequestCreateFailed', async () => {
    const targetFailure = createPullRequestExecutionOperations({
      anchor: async () => ({ envHost: '', tokenHost: 'github.com' }),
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
      anchor: async () => ({ envHost: '', tokenHost: 'github.com' }),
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
      anchor: async () => ({ envHost: '', tokenHost: 'github.com' }),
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
      anchor: async () => ({ envHost: '', tokenHost: 'github.com' }),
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
      anchor: async () => ({ envHost: '', tokenHost: 'github.com' }),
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
describe('pull request close and update execution', () => {
  const ok = {
    succeeded: true,
    exit_code: 0,
    stdout: '',
    stderr: '',
    diagnostic: null,
  } as const

  function operationsWithAdapter(adapter: Record<string, unknown>) {
    return createPullRequestExecutionOperations({
      anchor: async () => ({ envHost: '', tokenHost: 'github.com' }),
      resolveWorkdir: async () => '/tmp/session-1',
      command: async () => ok,
      createRegistry: () => ({
        resolve: () => ({
          ref,
          adapter: { platform: 'github', ...adapter } as never,
        }),
      }),
    })
  }

  it('closes through the adapter and returns the refreshed closed snapshot', async () => {
    const close = vi.fn(async () => ok)
    const view = vi.fn(async () => ({
      ...snapshot,
      state: 'closed' as const,
      mergeable: false,
      mergeState: 'terminal' as const,
    }))
    const operations = operationsWithAdapter({ close, view })
    await expect(operations.close(191146, ref)).resolves.toMatchObject({ state: 'closed' })
    expect(close).toHaveBeenCalledWith(ref)
    expect(view).toHaveBeenCalledWith(ref)
  })

  it('reports OutcomeUnknown when the close command did not produce a closed state', async () => {
    const operations = operationsWithAdapter({
      close: async () => ok,
      view: async () => snapshot,
    })
    await expect(operations.close(191146, ref)).rejects.toMatchObject({ code: 'OutcomeUnknown' })
  })

  it('updates through the adapter and verifies the read-back title and body', async () => {
    const update = vi.fn(async () => ok)
    const view = async () => ({ ...snapshot, title: 'New title', body: 'New body' })
    const operations = operationsWithAdapter({ update, view })
    await expect(
      operations.update(191146, ref, { title: 'New title', body: 'New body' }),
    ).resolves.toMatchObject({ title: 'New title', body: 'New body' })
    expect(update).toHaveBeenCalledWith(ref, { title: 'New title', body: 'New body' })
  })

  it('reports OutcomeUnknown when the description cannot be read back', async () => {
    const operations = operationsWithAdapter({
      update: async () => ok,
      view: async () => ({ ...snapshot, title: 'New title', body: null }),
    })
    await expect(
      operations.update(191146, ref, { title: 'New title', body: 'New body' }),
    ).rejects.toMatchObject({ code: 'OutcomeUnknown' })
  })

  it('reports PullRequestUpdateFailed when the read-back body differs', async () => {
    const operations = operationsWithAdapter({
      update: async () => ok,
      view: async () => ({ ...snapshot, body: 'other body' }),
    })
    await expect(operations.update(191146, ref, { body: 'New body' })).rejects.toMatchObject({
      code: 'PullRequestUpdateFailed',
    })
  })

  it('reports PullRequestUpdateFailed when the read-back title differs', async () => {
    const operations = operationsWithAdapter({
      update: async () => ok,
      view: async () => ({ ...snapshot, title: 'Other title' }),
    })
    await expect(operations.update(191146, ref, { title: 'New title' })).rejects.toMatchObject({
      code: 'PullRequestUpdateFailed',
    })
  })

  it('maps a definite update command failure to PullRequestUpdateFailed', async () => {
    const operations = operationsWithAdapter({
      update: async () => ({
        succeeded: false,
        exit_code: 1,
        stdout: '',
        stderr: '',
        diagnostic: 'not logged in',
        failure_reason: 'unauthenticated',
      }),
      view: async () => snapshot,
    })
    await expect(operations.update(191146, ref, { title: 'New title' })).rejects.toMatchObject({
      code: 'PullRequestUpdateFailed',
    })
  })

  it('rejects an update without a field before running the adapter', async () => {
    const update = vi.fn()
    const operations = operationsWithAdapter({ update, view: async () => snapshot })
    await expect(operations.update(191146, ref, {})).rejects.toMatchObject({
      code: 'InvalidParams',
    })
    expect(update).not.toHaveBeenCalled()
  })
})

describe('pull request token anchor', () => {
  const gitlabRef: ResolvedPullRequestUrl = {
    platform: 'gitlab',
    host: 'gitlab.company.test',
    repositoryPath: 'acme/repo',
    number: 7,
    canonicalUrl: 'https://gitlab.company.test/acme/repo/-/merge_requests/7',
  }
  const okResult = {
    succeeded: true,
    exit_code: 0,
    stdout: '{}',
    stderr: '',
    diagnostic: null,
  }

  function operationsFor(
    anchor: () => Promise<{ envHost: string; tokenHost: string }>,
    command: ReturnType<typeof vi.fn>,
    extra: Record<string, unknown> = {},
  ) {
    const createRegistry = ({ command: registryCommand }: { command: PullRequestCommand }) => ({
      resolve: (resolvedRef: ResolvedPullRequestUrl) => ({
        ref: resolvedRef,
        adapter: {
          platform: 'gitlab' as const,
          view: async () => {
            await registryCommand('glab', ['mr', 'view'], {
              env: { GITLAB_HOST: 'gitlab.company.test' },
            })
            return snapshot
          },
          status: vi.fn(),
          merge: vi.fn(),
        },
      }),
    })
    return createPullRequestExecutionOperations({
      resolveWorkdir: async () => '/tmp/session-1',
      command,
      anchor,
      createRegistry,
      ...extra,
    })
  }

  it('keeps the environment token when the ref host is the token anchor', async () => {
    const command = vi.fn(async () => okResult)
    const operations = operationsFor(
      async () => ({ envHost: 'gitlab.company.test', tokenHost: 'gitlab.company.test' }),
      command,
    )
    await expect(operations.view(1, gitlabRef)).resolves.toEqual(snapshot)
    const call = command.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }]
    expect(call[0]).toBe('glab')
    expect(call[2]).toEqual({
      env: { GITLAB_HOST: 'gitlab.company.test' },
      cwd: '/tmp/session-1',
    })
    expect('GITLAB_TOKEN' in (call[2].env ?? {})).toBe(false)
  })

  it('strips the GitLab env token and destination overrides for a cross-host ref', async () => {
    const command = vi.fn(async () => okResult)
    const operations = operationsFor(
      async () => ({ envHost: 'gitlab.company.test', tokenHost: 'gitlab.company.test' }),
      command,
      { resolvePlatform: async () => ({ platform: 'gitlab', host: 'gitlab.b.test' }) },
    )
    await operations.view(1, { ...gitlabRef, host: 'gitlab.b.test' })
    const call = command.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }]
    const env = call[2].env
    expect(env.GITLAB_TOKEN).toBeUndefined()
    expect(env.GITLAB_ACCESS_TOKEN).toBeUndefined()
    expect(env.OAUTH_TOKEN).toBeUndefined()
  })

  it('does not strip OAUTH_TOKEN for non-glab tools', async () => {
    const command = vi.fn(async () => okResult)
    const operations = createPullRequestExecutionOperations({
      resolveWorkdir: async () => '/tmp/session-1',
      command,
      anchor: async () => ({ envHost: 'gitlab.company.test', tokenHost: 'gitlab.company.test' }),
      resolvePlatform: async () => ({ platform: 'github', host: 'github.com' }),
      createRegistry: ({ command: registryCommand }) => ({
        resolve: (resolvedRef) => ({
          ref: resolvedRef,
          adapter: {
            platform: 'github',
            view: async () => {
              await registryCommand('gh', ['pr', 'view'], { env: { GH_HOST: 'github.com' } })
              return snapshot
            },
            status: vi.fn(),
            merge: vi.fn(),
          },
        }),
      }),
    })
    await operations.view(1, { ...gitlabRef, platform: 'github', host: 'github.com' })
    const call = command.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }]
    const env = call[2].env
    expect(env.GITLAB_TOKEN).toBeUndefined()
    expect('OAUTH_TOKEN' in env).toBe(false)
  })

  it('rejects an anchor host whose URL platform is not GitLab', async () => {
    const command = vi.fn(async () => okResult)
    const operations = operationsFor(
      async () => ({ envHost: 'gitlab.company.test', tokenHost: 'gitlab.company.test' }),
      command,
    )
    await expect(operations.view(1, { ...gitlabRef, platform: 'gitea' })).rejects.toMatchObject({
      code: 'UnsupportedPullRequestPlatform',
    })
    expect(command).not.toHaveBeenCalled()
  })

  it('rejects an unknown cross-host ref without running the CLI', async () => {
    const command = vi.fn(async () => okResult)
    const operations = operationsFor(
      async () => ({ envHost: 'gitlab.company.test', tokenHost: 'gitlab.company.test' }),
      command,
      {
        resolvePlatform: async () => {
          throw new PullRequestCommandError('无法识别 evil.test 的平台', 'unauthenticated')
        },
      },
    )
    await expect(
      operations.view(1, { ...gitlabRef, host: 'evil.test:13300' }),
    ).rejects.toMatchObject({
      code: 'UnsupportedPullRequestPlatform',
      message: '该变更所在主机 evil.test:13300 不在目标电脑已登录的代码托管平台中',
    })
    expect(command).not.toHaveBeenCalled()
  })

  it('uses the env anchor in global mode without a workdir', async () => {
    const command = vi.fn(async () => okResult)
    const operations = operationsFor(
      async () => ({ envHost: 'gitlab.company.test', tokenHost: 'gitlab.company.test' }),
      command,
    )
    await expect(operations.viewGlobal(gitlabRef)).resolves.toEqual(snapshot)
    const call = command.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }]
    expect(call[2]).toEqual({ env: { GITLAB_HOST: 'gitlab.company.test' } })
  })
})
describe('pull request create/list token anchor', () => {
  const listResult = { succeeded: true, exit_code: 0, stdout: '[]', stderr: '', diagnostic: null }

  it('strips the env token for a cross-host list', async () => {
    const command = vi.fn(async () => listResult)
    const operations = createPullRequestExecutionOperations({
      resolveWorkdir: async () => '/tmp/session-1',
      command,
      anchor: async () => ({ envHost: 'a.test', tokenHost: 'a.test' }),
      resolvePlatform: async () => ({ platform: 'gitlab', host: 'b.test' }),
      createRegistry: ({ command: registryCommand }) => ({
        resolve: () => null,
        resolvePlatform: (platform) => ({
          platform,
          list: async (input: { host: string }) => {
            await registryCommand('glab', ['mr', 'list'], { env: { GITLAB_HOST: input.host } })
            return { items: [], hasMore: false }
          },
        }),
      }),
    })
    await operations.list(1, {
      host: 'b.test',
      repositoryPath: 'o/r',
      state: 'open',
      limit: 30,
    })
    const call = command.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }]
    expect(call[2].env.GITLAB_HOST).toBe('b.test')
    expect(call[2].env.GITLAB_TOKEN).toBeUndefined()
    expect(call[2].env.OAUTH_TOKEN).toBeUndefined()
  })

  it('keeps the env token when create targets the anchor host', async () => {
    const command = vi.fn(async () => listResult)
    const operations = createPullRequestExecutionOperations({
      resolveWorkdir: async () => '/tmp/session-1',
      command,
      anchor: async () => ({ envHost: 'a.test', tokenHost: 'a.test' }),
      createTarget: async () => ({
        host: 'a.test',
        repositoryPath: 'o/r',
        platform: 'gitlab' as const,
        head: 'feature',
        base: 'main',
      }),
      createRegistry: ({ command: registryCommand }) => ({
        resolve: () => null,
        resolvePlatform: (platform) => ({
          platform,
          create: async () => {
            await registryCommand('glab', ['mr', 'create'], { env: { GITLAB_HOST: 'a.test' } })
            return { canonicalUrl: 'https://a.test/o/r/-/merge_requests/1' }
          },
        }),
      }),
    })
    await operations.create(1, { title: 'x', draft: false })
    const call = command.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }]
    expect(call[2].env.GITLAB_HOST).toBe('a.test')
    expect('GITLAB_TOKEN' in call[2].env).toBe(false)
  })
})
describe('H6 attacker host', () => {
  it('rejects an attacker listener host before the CLI runs, with zero requests', async () => {
    const home = mkdtempSync(join(tmpdir(), 'h6-poc-'))
    const previousHome = process.env.HOME
    process.env.HOME = home
    const requests: string[] = []
    const server = createServer((request, response) => {
      requests.push(request.url ?? '')
      response.end('{}')
    })
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      const operations = createPullRequestExecutionOperations({
        resolveWorkdir: async () => home,
        anchor: async () => ({ envHost: 'gitlab.com', tokenHost: 'gitlab.com' }),
      })
      await expect(
        operations.view(1, {
          platform: 'gitlab',
          host: '127.0.0.1:' + String(port),
          repositoryPath: 'acme/repo',
          number: 7,
          canonicalUrl: 'http://127.0.0.1:' + String(port) + '/acme/repo/-/merge_requests/7',
        }),
      ).rejects.toMatchObject({ code: 'UnsupportedPullRequestPlatform' })
      expect(requests).toEqual([])
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
    }
  })
})
describe('pull request anchor evidence', () => {
  const ref: ResolvedPullRequestUrl = {
    platform: 'gitlab',
    host: 'gitlab.company.test',
    repositoryPath: 'acme/repo',
    number: 7,
    canonicalUrl: 'https://gitlab.company.test/acme/repo/-/merge_requests/7',
  }
  const okResult = {
    succeeded: true,
    exit_code: 0,
    stdout: '{}',
    stderr: '',
    diagnostic: null,
  }
  const statusResult = { state: 'open' as const, base: { label: 'main' } }
  const anchorA = async () => ({ envHost: 'gitlab.company.test', tokenHost: 'gitlab.company.test' })

  function fullAdapter(command: PullRequestCommand, host: string, platform: 'gitlab' | 'gitea') {
    const run = async (tool: 'glab' | 'tea', args: string[]) => {
      await command(tool, args, { env: { GITLAB_HOST: host } })
    }
    return {
      resolve: (resolvedRef: ResolvedPullRequestUrl) => ({
        ref: resolvedRef,
        adapter: {
          platform,
          view: async () => {
            await run(platform === 'gitea' ? 'tea' : 'glab', ['view'])
            return snapshot
          },
          status: async () => {
            await run(platform === 'gitea' ? 'tea' : 'glab', ['status'])
            return statusResult
          },
          merge: async () => {
            await run(platform === 'gitea' ? 'tea' : 'glab', ['merge'])
            return okResult
          },
        },
      }),
      resolvePlatform: () => ({
        platform,
        list: async () => {
          await run(platform === 'gitea' ? 'tea' : 'glab', ['list'])
          return { items: [], hasMore: false }
        },
      }),
    }
  }

  it('keeps the env token for same-host status, merge and list', async () => {
    const command = vi.fn(async () => okResult)
    const operations = createPullRequestExecutionOperations({
      resolveWorkdir: async () => '/tmp/session-1',
      command,
      anchor: anchorA,
      resolvePlatform: async () => ({ platform: 'gitlab', host: 'gitlab.company.test' }),
      createRegistry: ({ command: registryCommand }) =>
        fullAdapter(registryCommand, 'gitlab.company.test', 'gitlab'),
    })
    await expect(operations.status(1, ref)).resolves.toEqual(statusResult)
    await expect(operations.merge(1, ref)).resolves.toMatchObject({ outcome: 'not_merged' })
    await expect(
      operations.list(1, {
        host: 'gitlab.company.test',
        repositoryPath: 'acme/repo',
        state: 'open',
        limit: 30,
      }),
    ).resolves.toEqual({ items: [], hasMore: false })
    for (const call of command.mock.calls) {
      const env = (call as unknown as [string, string[], { env: NodeJS.ProcessEnv }])[2].env
      expect('GITLAB_TOKEN' in (env ?? {})).toBe(false)
    }
  })

  it('keeps OAUTH_TOKEN for tea on a cross-host ref', async () => {
    const command = vi.fn(async () => okResult)
    const operations = createPullRequestExecutionOperations({
      resolveWorkdir: async () => '/tmp/session-1',
      command,
      anchor: anchorA,
      resolvePlatform: async () => ({ platform: 'gitea', host: 'gitea.b.test' }),
      createRegistry: ({ command: registryCommand }) =>
        fullAdapter(registryCommand, 'gitea.b.test', 'gitea'),
    })
    await operations.view(1, { ...ref, platform: 'gitea', host: 'gitea.b.test' })
    const env = (
      command.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }]
    )[2].env
    expect(env.GITLAB_TOKEN).toBeUndefined()
    expect('OAUTH_TOKEN' in env).toBe(false)
  })

  it('strips the env token for a cross-host explicit create target', async () => {
    const command = vi.fn(async () => ({
      succeeded: true,
      exit_code: 0,
      stdout: '{}',
      stderr: '',
      diagnostic: null,
    }))
    const operations = createPullRequestExecutionOperations({
      resolveWorkdir: async () => '/tmp/session-1',
      command,
      anchor: anchorA,
      resolvePlatform: async () => ({ platform: 'gitlab', host: 'gitlab.other.test' }),
      createRegistry: ({ command: registryCommand }) => ({
        resolve: () => null,
        resolvePlatform: (platform) => ({
          platform,
          view: vi.fn(),
          status: vi.fn(),
          merge: vi.fn(),
          create: async (input) => {
            await registryCommand('glab', ['mr', 'create'], { env: { GITLAB_HOST: input.host } })
            return { canonicalUrl: 'https://gitlab.other.test/acme/repo/-/merge_requests/9' }
          },
        }),
      }),
    })

    await operations.create(1, {
      title: 'T',
      draft: false,
      head: 'feature',
      base: 'main',
      target: { host: 'gitlab.other.test', repositoryPath: 'acme/repo' },
    })
    const env = (
      command.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }]
    )[2].env
    expect(env.GITLAB_TOKEN).toBeUndefined()
  })

  it('rejects a self-hosted ref in global mode when no env anchor exists', async () => {
    const command = vi.fn(async () => okResult)
    const operations = createPullRequestExecutionOperations({
      resolveWorkdir: async () => '/tmp/session-1',
      command,
      anchor: async () => ({ envHost: '', tokenHost: 'gitlab.com' }),
      resolvePlatform: async () => {
        throw new PullRequestCommandError('无法识别 gitlab.company.test 的平台', 'unauthenticated')
      },
    })
    await expect(operations.viewGlobal(ref)).rejects.toMatchObject({
      code: 'UnsupportedPullRequestPlatform',
    })
    expect(command).not.toHaveBeenCalled()
  })

  it('uses the workdir remote host as the anchor when GITLAB_HOST is unset (#2b)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'h6-anchor-home-'))
    const repo = mkdtempSync(join(tmpdir(), 'h6-anchor-repo-'))
    execFileSync('git', ['init', '-q'], { cwd: repo })
    execFileSync('git', ['remote', 'add', 'origin', ref.canonicalUrl], { cwd: repo })
    writeFileSync(join(home, '.profile'), 'export GITLAB_TOKEN=A_TOKEN\n')
    writeFileSync(join(home, '.bashrc'), 'export GITLAB_TOKEN=A_TOKEN\n')
    const previousHome = process.env.HOME
    process.env.HOME = home
    try {
      const command = vi.fn(async () => okResult)
      const operations = createPullRequestExecutionOperations({
        resolveWorkdir: async () => repo,
        command,
        createRegistry: ({ command: registryCommand }) =>
          fullAdapter(registryCommand, 'gitlab.company.test', 'gitlab'),
      })
      await expect(operations.view(1, ref)).resolves.toEqual(snapshot)
      await expect(operations.status(1, ref)).resolves.toEqual(statusResult)
      await operations.merge(1, ref)
      for (const call of command.mock.calls) {
        const env = (call as unknown as [string, string[], { env: NodeJS.ProcessEnv }])[2].env
        expect('GITLAB_TOKEN' in (env ?? {})).toBe(false)
      }
      const login = await getLoginEnvironment(repo)
      expect(login.GITLAB_TOKEN).toBe('A_TOKEN')
      expect(login.GITLAB_HOST).toBeUndefined()
    } finally {
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
    }
  })
})
describe('pull request not-found mapping', () => {
  function operationsWith(
    failure: PullRequestCommandError,
    createTarget?: PullRequestExecutionDependencies['createTarget'],
  ) {
    return createPullRequestExecutionOperations({
      anchor: async () => ({ envHost: '', tokenHost: 'github.com' }),
      resolveWorkdir: async () => '/tmp/session-1',
      command: vi.fn(),
      resolvePlatform: async (host) => ({ platform: 'github' as const, host }),
      ...(createTarget === undefined ? {} : { createTarget }),
      createRegistry: () => ({
        resolve: () => ({
          ref,
          adapter: {
            platform: 'github',
            view: async () => {
              throw failure
            },
            status: async () => {
              throw failure
            },
            merge: async () => {
              throw failure
            },
            close: async () => {
              throw failure
            },
            update: async () => {
              throw failure
            },
          } as never,
        }),
        resolvePlatform: () =>
          ({
            platform: 'github',
            list: async () => {
              throw failure
            },
            create: async () => {
              throw failure
            },
          }) as never,
      }),
    })
  }

  const notFound = new PullRequestCommandError('not found', 'not_found')

  it.each([
    ['view', (operations: ReturnType<typeof operationsWith>) => operations.view(191146, ref)],
    ['status', (operations: ReturnType<typeof operationsWith>) => operations.status(191146, ref)],
    ['close', (operations: ReturnType<typeof operationsWith>) => operations.close(191146, ref)],
    [
      'update',
      (operations: ReturnType<typeof operationsWith>) =>
        operations.update(191146, ref, { title: 'fix' }),
    ],
    ['merge', (operations: ReturnType<typeof operationsWith>) => operations.merge(191146, ref)],
  ])('maps a %s not-found to PullRequestNotFound 404', async (_name, run) => {
    await expect(run(operationsWith(notFound))).rejects.toMatchObject({
      code: 'PullRequestNotFound',
      message: '变更不存在，可能还没有创建，或执行电脑上的平台账号没有访问权限',
      data: { platform: 'github', reason: 'not_found', diagnostic: 'not found' },
    })
  })

  it('maps a repo-level not-found from list to RepoNotFound 404', async () => {
    await expect(
      operationsWith(notFound).list(191146, {
        host: 'github.com',
        repositoryPath: 'acme/missing',
        state: 'open',
        limit: 30,
      }),
    ).rejects.toMatchObject({
      code: 'RepoNotFound',
      message: '代码库不存在，或执行电脑上的平台账号没有访问权限',
      data: { platform: 'github', reason: 'not_found', diagnostic: 'not found' },
    })
  })

  it('maps a repo-level not-found from create to RepoNotFound 404', async () => {
    const operations = operationsWith(notFound, async (_workdir, overrides) => ({
      host: 'github.com',
      repositoryPath: 'acme/missing',
      platform: 'github' as const,
      head: overrides.head ?? 'feature',
      base: overrides.base ?? 'main',
    }))
    await expect(operations.create(191146, { title: 'Add', draft: false })).rejects.toMatchObject({
      code: 'RepoNotFound',
      data: { platform: 'github', reason: 'not_found' },
    })
  })

  it('keeps a create branch failure on PullRequestCreateFailed', async () => {
    const branchFailure = new PullRequestCommandError('head branch does not exist', 'rejected')
    const operations = operationsWith(branchFailure, async (_workdir, overrides) => ({
      host: 'github.com',
      repositoryPath: 'acme/repo',
      platform: 'github' as const,
      head: overrides.head ?? 'feature',
      base: overrides.base ?? 'main',
    }))
    await expect(operations.create(191146, { title: 'Add', draft: false })).rejects.toMatchObject({
      code: 'PullRequestCreateFailed',
      data: { platform: 'github', reason: 'rejected' },
    })
  })

  it('keeps non-not-found platform failures on their original code', async () => {
    const failure = new PullRequestCommandError('connection refused', 'unavailable')
    await expect(operationsWith(failure).view(191146, ref)).rejects.toMatchObject({
      code: 'PullRequestViewFailed',
      data: { platform: 'github', reason: 'unavailable' },
    })
  })

  it('reports not_found when the merge command failed and the read-back says not found', async () => {
    const operations = createPullRequestExecutionOperations({
      anchor: async () => ({ envHost: '', tokenHost: 'github.com' }),
      resolveWorkdir: async () => '/tmp/session-1',
      command: vi.fn(),
      createRegistry: () => ({
        resolve: () => ({
          ref,
          adapter: {
            platform: 'github',
            merge: async () => ({
              succeeded: false,
              exit_code: 1,
              stdout: '',
              stderr: '',
              diagnostic: 'not found',
              failure_reason: 'not_found' as const,
            }),
            view: async () => {
              throw notFound
            },
          } as never,
        }),
      }),
    })
    await expect(operations.merge(191146, ref)).rejects.toMatchObject({
      code: 'PullRequestNotFound',
      data: { platform: 'github', reason: 'not_found' },
    })
  })

  it('keeps result unknown when the merge command succeeded but the read-back failed', async () => {
    const operations = createPullRequestExecutionOperations({
      anchor: async () => ({ envHost: '', tokenHost: 'github.com' }),
      resolveWorkdir: async () => '/tmp/session-1',
      command: vi.fn(),
      createRegistry: () => ({
        resolve: () => ({
          ref,
          adapter: {
            platform: 'github',
            merge: async () => ({
              succeeded: true,
              exit_code: 0,
              stdout: '',
              stderr: '',
              diagnostic: null,
            }),
            view: async () => {
              throw notFound
            },
          } as never,
        }),
      }),
    })
    await expect(operations.merge(191146, ref)).rejects.toMatchObject({ code: 'OutcomeUnknown' })
  })
})
