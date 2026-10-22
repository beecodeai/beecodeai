import { beforeEach, describe, expect, it, vi } from 'vitest'

const runLoginShellProcess = vi.hoisted(() => vi.fn())
const getLoginEnvironment = vi.hoisted(() => vi.fn(async () => ({ PATH: '/login/bin' })))
const resolveRealBin = vi.hoisted(() => vi.fn((tool: string) => `/real/bin/${tool}`))

vi.mock('../../src/services/login-shell.js', () => {
  class LoginShellCommandError extends Error {
    constructor(
      public readonly kind: string,
      message: string,
      public readonly details: { exitCode?: number | null; stderr?: Buffer } = {},
    ) {
      super(message)
    }

    get exitCode(): number | null | undefined {
      return this.details.exitCode
    }

    get stderr(): Buffer | undefined {
      return this.details.stderr
    }
  }

  return {
    LoginShellCommandError,
    buildLoginSeed: () => ({}),
    getLoginEnvironment,
    runLoginShellProcess,
  }
})

vi.mock('../../src/services/real-bin.js', () => ({ resolveRealBin }))

import { LoginShellCommandError } from '../../src/services/login-shell.js'
import { runPullRequestCommand } from '../../src/services/pull-request-adapters.js'
import { createPullRequestExecutionOperations } from '../../src/services/pull-request-execution.js'

describe('runPullRequestCommand', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getLoginEnvironment.mockResolvedValue({ PATH: '/login/bin' })
    resolveRealBin.mockImplementation((tool: string) => `/real/bin/${tool}`)
  })

  it('reuses the cached login environment and overlays command credentials', async () => {
    runLoginShellProcess.mockResolvedValue({ stdout: Buffer.from('{}'), stderr: Buffer.alloc(0) })

    await runPullRequestCommand('gh', ['pr', 'view'], {
      cwd: '/repo',
      env: { GH_TOKEN: 'token' },
    })

    expect(getLoginEnvironment).toHaveBeenCalledWith('/repo')
    expect(resolveRealBin).toHaveBeenCalledWith('gh', { pathEnv: '/login/bin' })
    expect(runLoginShellProcess).toHaveBeenCalledWith(
      expect.objectContaining({
        executable: '/real/bin/gh',
        resolvedEnv: { PATH: '/login/bin', GH_TOKEN: 'token' },
      }),
    )
    expect(runLoginShellProcess.mock.calls[0][0]).not.toHaveProperty('env')
  })

  it('reports a platform tool missing from the login PATH without spawning a guard wrapper', async () => {
    resolveRealBin.mockReturnValue(null)

    await expect(
      runPullRequestCommand('mcporter', ['call', 'gitee.merge_pull']),
    ).resolves.toMatchObject({
      succeeded: false,
      failure_reason: 'not_installed',
    })
    expect(runLoginShellProcess).not.toHaveBeenCalled()
  })

  it('reports login-shell exit 127 as a missing platform tool', async () => {
    runLoginShellProcess.mockRejectedValue(
      new LoginShellCommandError('nonzero_exit', 'gh failed with exit code 127', {
        exitCode: 127,
        stderr: Buffer.from('bash: gh: command not found\n'),
      }),
    )

    await expect(runPullRequestCommand('gh', ['pr', 'view'])).resolves.toMatchObject({
      succeeded: false,
      exit_code: 127,
      failure_reason: 'not_installed',
      diagnostic: 'bash: gh: command not found',
    })
  })

  it('reports a directly spawned missing platform tool as not installed', async () => {
    runLoginShellProcess.mockRejectedValue(
      new LoginShellCommandError('spawn', 'gh failed to start: spawn gh ENOENT'),
    )

    await expect(runPullRequestCommand('gh', ['pr', 'view'])).resolves.toMatchObject({
      succeeded: false,
      failure_reason: 'not_installed',
      diagnostic: 'gh failed to start: spawn gh ENOENT',
    })
  })
})
describe('execution cross-host env', () => {
  it('strips the anchor GitLab token from the final glab environment', async () => {
    vi.clearAllMocks()
    getLoginEnvironment.mockResolvedValue({
      PATH: '/login/bin',
      GITLAB_TOKEN: 'A_TOKEN',
      GITLAB_ACCESS_TOKEN: 'A_ACCESS',
      OAUTH_TOKEN: 'A_OAUTH',
      GITLAB_HOST: 'a.test',
    })
    runLoginShellProcess.mockResolvedValue({
      stdout: Buffer.from('{}'),
      stderr: Buffer.alloc(0),
    })
    const operations = createPullRequestExecutionOperations({
      resolveWorkdir: async () => '/repo',
      anchor: async () => ({ envHost: 'a.test', tokenHost: 'a.test' }),
      resolvePlatform: async () => ({ platform: 'gitlab', host: 'b.test' }),
      createRegistry: ({ command: registryCommand }) => ({
        resolve: (ref) => ({
          ref,
          adapter: {
            platform: 'gitlab',
            view: async () => {
              await registryCommand('glab', ['mr', 'view'], { env: { GITLAB_HOST: 'b.test' } })
              return {} as never
            },
            status: async () => ({}) as never,
            merge: async () => ({}) as never,
          },
        }),
      }),
    })
    await operations.view(1, {
      platform: 'gitlab',
      host: 'b.test',
      repositoryPath: 'acme/repo',
      number: 7,
      canonicalUrl: 'https://b.test/acme/repo/-/merge_requests/7',
    })
    const passed = runLoginShellProcess.mock.calls[0][0] as {
      resolvedEnv: Record<string, string>
    }
    expect(passed.resolvedEnv.GITLAB_TOKEN).toBeUndefined()
    expect(passed.resolvedEnv.GITLAB_ACCESS_TOKEN).toBeUndefined()
    expect(passed.resolvedEnv.OAUTH_TOKEN).toBeUndefined()
    expect(passed.resolvedEnv.GITLAB_HOST).toBe('b.test')
    expect(passed.resolvedEnv.PATH).toBe('/login/bin')
  })
})
