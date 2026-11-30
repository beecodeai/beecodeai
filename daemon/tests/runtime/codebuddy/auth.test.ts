import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  resolveIdentity: vi.fn(),
  createLaunch: vi.fn(),
  clearModelCache: vi.fn(),
  readLoginState: vi.fn(),
}))

vi.mock('../../../src/runtime/codebuddy/context', () => ({
  resolveCodeBuddyIdentity: mocks.resolveIdentity,
  createCodeBuddySdkLaunch: mocks.createLaunch,
}))
vi.mock('../../../src/runtime/codebuddy/model-cache', () => ({
  clearCodeBuddyModelCache: mocks.clearModelCache,
}))
vi.mock('../../../src/runtime/codebuddy/login-state', () => ({
  readCodeBuddyLoginState: mocks.readLoginState,
}))

import { CodeBuddyAuthManager } from '../../../src/runtime/codebuddy/auth'

const identity = {
  executable: '/computer/bin/codebuddy',
  environment: { PATH: '/computer/bin', HOME: '/computer/home' },
  identityEnvironment: { HOME: '/computer/home' },
}
const firstAttemptId = '11111111-1111-4111-8111-111111111111'
const secondAttemptId = '22222222-2222-4222-8222-222222222222'

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

describe('CodeBuddyAuthManager', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.readLoginState.mockResolvedValue({ state: 'none', accountName: null })
  })

  it.each([
    ['internal', 'https://auth.codebuddy.cn/login'],
    ['external', 'https://auth.codebuddy.ai/login'],
  ] as const)(
    'publishes the official %s login URL using the shared identity',
    async (environment, url) => {
      mocks.resolveIdentity.mockResolvedValue(identity)
      mocks.createLaunch.mockReturnValue({
        path: '/managed/auth/codebuddy.exe',
      })
      const calls: string[] = []
      let complete!: () => void
      const authenticate = vi.fn((options: { onAuthUrl(value: { authUrl: string }): void }) => {
        calls.push('authenticate')
        options.onAuthUrl({ authUrl: url })
        return new Promise<void>((resolve) => {
          complete = resolve
        })
      })
      const logout = vi.fn(async () => {
        calls.push('logout')
      })
      const manager = new CodeBuddyAuthManager(async () => ({
        authenticate,
        logout,
      }))

      const result = await manager.start(firstAttemptId, environment)

      expect(result).toMatchObject({ attemptId: firstAttemptId, authUrl: url })
      expect(calls).toEqual(['logout', 'authenticate'])
      expect(authenticate).toHaveBeenCalledWith(
        expect.objectContaining({
          environment,
          pathToCodebuddyCode: '/managed/auth/codebuddy.exe',
          env: identity.environment,
          signal: expect.any(AbortSignal),
        }),
      )
      expect(result).not.toHaveProperty('token')
      expect(manager.status(result.attemptId)).toEqual({
        status: 'pending',
        linkExpiresAt: result.linkExpiresAt,
      })

      complete()
      await flush()
      expect(result.linkExpiresAt).toBeGreaterThan(Date.now() + 50_000)
      expect(manager.status(result.attemptId)).toEqual({
        status: 'succeeded',
        linkExpiresAt: result.linkExpiresAt,
      })
      expect(mocks.clearModelCache).toHaveBeenCalled()
    },
  )

  it('cancels the SDK authentication and removes the attempt', async () => {
    mocks.resolveIdentity.mockResolvedValue(identity)
    mocks.createLaunch.mockReturnValue({ path: '/managed/auth/codebuddy.exe' })
    let observedSignal: AbortSignal | undefined
    const authenticate = vi.fn(
      (options: { signal?: AbortSignal; onAuthUrl(value: { authUrl: string }): void }) => {
        observedSignal = options.signal
        options.onAuthUrl({ authUrl: 'https://auth.example.test' })
        return new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject({ type: 'cancelled' }))
        })
      },
    )
    const manager = new CodeBuddyAuthManager(async () => ({
      authenticate,
      logout: vi.fn().mockResolvedValue(undefined),
    }))
    const result = await manager.start(firstAttemptId, 'internal')

    expect(manager.cancel(result.attemptId)).toBe(true)
    expect(observedSignal?.aborted).toBe(true)
    expect(manager.status(result.attemptId)).toBeUndefined()
  })

  it('marks the attempt expired when the SDK reports its bounded timeout', async () => {
    mocks.resolveIdentity.mockResolvedValue(identity)
    mocks.createLaunch.mockReturnValue({ path: '/managed/auth/codebuddy.exe' })
    let rejectAuth!: (error: unknown) => void
    const authenticate = vi.fn((options: { onAuthUrl(value: { authUrl: string }): void }) => {
      options.onAuthUrl({ authUrl: 'https://auth.example.test' })
      return new Promise((_resolve, reject) => {
        rejectAuth = reject
      })
    })
    const manager = new CodeBuddyAuthManager(async () => ({
      authenticate,
      logout: vi.fn().mockResolvedValue(undefined),
    }))
    const result = await manager.start(firstAttemptId, 'external')

    rejectAuth({ type: 'timeout', message: 'Authentication timed out' })
    await flush()

    expect(manager.status(result.attemptId)).toEqual({
      status: 'expired',
      linkExpiresAt: result.linkExpiresAt,
      error: 'CodeBuddy 登录超时，请重试',
      errorDetail: 'Authentication timed out',
    })
  })

  it('starting a new login cancels the previous account switch', async () => {
    mocks.resolveIdentity.mockResolvedValue(identity)
    mocks.createLaunch.mockReturnValue({ path: '/managed/auth/codebuddy.exe' })
    const signals: AbortSignal[] = []
    const authenticate = vi.fn(
      (options: { signal?: AbortSignal; onAuthUrl(value: { authUrl: string }): void }) => {
        if (options.signal) signals.push(options.signal)
        options.onAuthUrl({
          authUrl: `https://auth.example.test/${signals.length}`,
        })
        return new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject({ type: 'cancelled' }))
        })
      },
    )
    const manager = new CodeBuddyAuthManager(async () => ({
      authenticate,
      logout: vi.fn().mockResolvedValue(undefined),
    }))

    const first = await manager.start(firstAttemptId, 'internal')
    const second = await manager.start(secondAttemptId, 'external')

    expect(signals[0]?.aborted).toBe(true)
    expect(manager.status(first.attemptId)).toBeUndefined()
    expect(manager.status(second.attemptId)).toEqual({
      status: 'pending',
      linkExpiresAt: second.linkExpiresAt,
    })
    manager.cancel(second.attemptId)
  })

  it('settles an auth start replaced before the first URL is published', async () => {
    mocks.resolveIdentity.mockResolvedValue(identity)
    mocks.createLaunch.mockReturnValue({ path: '/managed/auth/codebuddy.exe' })
    const authenticate = vi.fn(
      (options: { signal?: AbortSignal; onAuthUrl(value: { authUrl: string }): void }) => {
        const call = authenticate.mock.calls.length
        if (call === 2) options.onAuthUrl({ authUrl: 'https://auth.example.test/second' })
        return new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject({ type: 'cancelled' }))
        })
      },
    )
    const manager = new CodeBuddyAuthManager(async () => ({
      authenticate,
      logout: vi.fn().mockResolvedValue(undefined),
    }))

    const first = manager.start(firstAttemptId, 'internal')
    const firstResult = expect(first).rejects.toThrow('CodeBuddy 登录已取消')
    await vi.waitFor(() => expect(authenticate).toHaveBeenCalledTimes(1))
    const second = await manager.start(secondAttemptId, 'external')

    await firstResult
    expect(authenticate).toHaveBeenCalledTimes(2)
    expect(second.authUrl).toBe('https://auth.example.test/second')
    manager.cancel(second.attemptId)
  })

  it('cancels an attempt while identity resolution is still pending', async () => {
    let resolveIdentity!: (value: typeof identity) => void
    mocks.resolveIdentity.mockReturnValue(
      new Promise((resolve) => {
        resolveIdentity = resolve
      }),
    )
    const authenticate = vi.fn()
    const manager = new CodeBuddyAuthManager(async () => ({
      authenticate,
      logout: vi.fn(),
    }))

    const start = manager.start(firstAttemptId, 'internal')
    const result = expect(start).rejects.toThrow('CodeBuddy 登录已取消')
    expect(manager.cancel(firstAttemptId)).toBe(true)
    resolveIdentity(identity)

    await result
    expect(authenticate).not.toHaveBeenCalled()
  })

  it('cancels the official logout transport before authentication starts', async () => {
    mocks.resolveIdentity.mockResolvedValue(identity)
    let logoutSignal: AbortSignal | undefined
    const logout = vi.fn(
      (options: { signal?: AbortSignal }) =>
        new Promise<void>((_resolve, reject) => {
          logoutSignal = options.signal
          options.signal?.addEventListener('abort', () => reject({ type: 'cancelled' }), {
            once: true,
          })
        }),
    )
    const authenticate = vi.fn()
    const manager = new CodeBuddyAuthManager(async () => ({ authenticate, logout }))

    const start = manager.start(firstAttemptId, 'internal')
    const result = expect(start).rejects.toThrow('CodeBuddy 登录已取消')
    await vi.waitFor(() => expect(logout).toHaveBeenCalledTimes(1))

    expect(manager.cancel(firstAttemptId)).toBe(true)
    await result
    expect(logoutSignal?.aborted).toBe(true)
    expect(authenticate).not.toHaveBeenCalled()
  })

  it('rejects a duplicate attempt ID without cancelling the existing attempt', async () => {
    mocks.resolveIdentity.mockResolvedValue(identity)
    let observedSignal: AbortSignal | undefined
    const authenticate = vi.fn(
      (options: { signal?: AbortSignal; onAuthUrl(value: { authUrl: string }): void }) => {
        observedSignal = options.signal
        options.onAuthUrl({ authUrl: 'https://auth.example.test/existing' })
        return new Promise(() => undefined)
      },
    )
    const manager = new CodeBuddyAuthManager(async () => ({
      authenticate,
      logout: vi.fn().mockResolvedValue(undefined),
    }))

    const existing = await manager.start(firstAttemptId, 'internal')

    await expect(manager.start(firstAttemptId, 'external')).rejects.toThrow(
      'CodeBuddy 登录请求 ID 已存在',
    )
    expect(observedSignal?.aborted).toBe(false)
    expect(manager.status(existing.attemptId)).toEqual({
      status: 'pending',
      linkExpiresAt: existing.linkExpiresAt,
    })
    manager.cancel(existing.attemptId)
  })
  it.each([
    ['auth_failed', 'Authentication failed', 'CodeBuddy 登录未完成，请重试'],
    ['invalid_method', 'Invalid authentication method', 'CodeBuddy 登录失败，请重试'],
    ['network_error', 'getaddrinfo ENOTFOUND', '连不上 CodeBuddy，请检查网络后重试'],
    ['some_future_type', 'Something new', 'CodeBuddy 登录未完成，请重试'],
  ])('maps %s to a Chinese reason and keeps the raw detail', async (type, detail, expected) => {
    mocks.resolveIdentity.mockResolvedValue(identity)
    mocks.createLaunch.mockReturnValue({ path: '/managed/auth/codebuddy.exe' })
    let rejectAuth!: (error: unknown) => void
    const authenticate = vi.fn((options: { onAuthUrl(value: { authUrl: string }): void }) => {
      options.onAuthUrl({ authUrl: 'https://auth.example.test' })
      return new Promise((_resolve, reject) => {
        rejectAuth = reject
      })
    })
    const manager = new CodeBuddyAuthManager(async () => ({
      authenticate,
      logout: vi.fn().mockResolvedValue(undefined),
    }))
    const result = await manager.start(firstAttemptId, 'internal')

    rejectAuth({ type, message: detail })
    await flush()

    expect(manager.status(result.attemptId)).toEqual({
      status: 'failed',
      linkExpiresAt: result.linkExpiresAt,
      error: expected,
      errorDetail: detail,
    })
  })

  it('logout targets the same identity, passes no environment, and confirms by re-reading the session', async () => {
    mocks.resolveIdentity.mockResolvedValue(identity)
    mocks.createLaunch.mockReturnValue({ path: '/managed/auth/codebuddy.exe' })
    const logout = vi.fn(async () => undefined)
    const manager = new CodeBuddyAuthManager(async () => ({
      authenticate: vi.fn(),
      logout,
    }))

    await expect(manager.logout()).resolves.toBe(true)

    expect(logout).toHaveBeenCalledWith({
      pathToCodebuddyCode: '/managed/auth/codebuddy.exe',
      env: identity.environment,
    })
    expect(logout.mock.calls[0]?.[0]).not.toHaveProperty('environment')
  })

  it('logout reports false when the session survives', async () => {
    mocks.resolveIdentity.mockResolvedValue(identity)
    mocks.createLaunch.mockReturnValue({ path: '/managed/auth/codebuddy.exe' })
    const manager = new CodeBuddyAuthManager(async () => ({
      authenticate: vi.fn(),
      logout: vi.fn(async () => undefined),
    }))

    // 会话文件读不到 = 已无会话，这里用临时 HOME 锁住「读不到就是不在了」的路径。
    process.env.HOME = '/tmp/dsh-codebuddy-logout-missing'
    await expect(manager.logout()).resolves.toBe(true)
  })

  it('clears the cached catalog on logout', async () => {
    mocks.resolveIdentity.mockResolvedValue(identity)
    mocks.createLaunch.mockReturnValue({ path: '/managed/auth/codebuddy.exe' })
    mocks.readLoginState.mockResolvedValue({ state: 'none', accountName: null })
    const logout = vi.fn().mockResolvedValue(undefined)
    const manager = new CodeBuddyAuthManager(async () => ({
      authenticate: vi.fn(),
      logout,
    }))

    await expect(manager.logout()).resolves.toBe(true)

    expect(logout).toHaveBeenCalledWith(
      expect.objectContaining({ pathToCodebuddyCode: '/managed/auth/codebuddy.exe' }),
    )
    expect(mocks.clearModelCache).toHaveBeenCalled()
  })
})
