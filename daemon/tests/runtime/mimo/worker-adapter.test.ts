import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkerStartConfig } from '../../../src/runtime/worker/worker-protocol'

const {
  mockBuildProvider,
  mockCreateServer,
  mockCreateClient,
  mockCreateSession,
  mockGetSession,
  mockMimoSession,
  mockResolveExternalProduct,
  mockResolveProviderModelInfo,
} = vi.hoisted(() => ({
  mockBuildProvider: vi.fn(),
  mockCreateServer: vi.fn(),
  mockCreateClient: vi.fn(),
  mockCreateSession: vi.fn(),
  mockGetSession: vi.fn(),
  mockMimoSession: vi.fn(),
  mockResolveExternalProduct: vi.fn(),
  mockResolveProviderModelInfo: vi.fn(),
}))

vi.mock('../../../src/services/opencode-server.js', () => ({
  buildOpencodeProviderFromEnv: (...args: unknown[]) => mockBuildProvider(...args),
  createPerSessionServer: (...args: unknown[]) => mockCreateServer(...args),
  MIMO_OFFICIAL_PROVIDER_KEY: 'xiaomi',
}))

vi.mock('../../../src/runtime/external-product.js', () => ({
  resolveSessionStartupProduct: (...args: unknown[]) => mockResolveExternalProduct(...args),
}))

vi.mock('@opencode-ai/sdk', () => ({
  createOpencodeClient: (...args: unknown[]) => mockCreateClient(...args),
}))
vi.mock('../../../src/services/model-utils.js', () => ({
  resolveProviderModelInfo: (...args: unknown[]) => mockResolveProviderModelInfo(...args),
}))
vi.mock('../../../src/runtime/mimo/MimoRuntimeSession.js', () => ({
  MimoRuntimeSession: mockMimoSession,
}))

import { createMimoWorkerSession } from '../../../src/runtime/mimo/worker-adapter'

const config: WorkerStartConfig = {
  runtimeType: 'mimocode',
  sessionId: 585616,
  taskId: 1019,
  agentId: 529838,
  workdir: '/workspace/a',
  messageStorePath: '/messages/a.sqlite',
  runtimeEnv: {},
  modelProviderId: 'provider-a',
  providerEnv: {
    OPENAI_API_KEY: 'key-a',
    OPENAI_BASE_URL: 'https://provider-a.example/v1',
    OPENAI_MODEL: 'model-a',
  },
  systemPrompt: 'system-a',
  systemPromptFile: '/var/lib/beecodeai-v6/runtime/system-prompt.md',
}

describe('createMimoWorkerSession', () => {
  const closeServer = vi.fn()
  const mockFetch = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    mockFetch.mockResolvedValue({ ok: true, status: 200 })
    vi.stubGlobal('fetch', mockFetch)
    mockBuildProvider.mockReturnValue({
      providerId: 480203,
      providerKey: 'provider-a',
      modelID: 'model-a',
    })
    mockResolveExternalProduct.mockResolvedValue({
      executable: '/home/user/.local/bin/mimo',
      version: 'mimo 0.1.5',
    })
    mockCreateServer.mockResolvedValue({
      url: 'http://127.0.0.1:9999',
      close: closeServer,
      onExit: vi.fn(),
    })
    mockCreateClient.mockReturnValue({
      session: { create: mockCreateSession, get: mockGetSession },
    })
    mockCreateSession.mockResolvedValue({ data: { id: 'mimo-new' } })
    mockGetSession.mockResolvedValue({ data: { id: 'mimo-old' } })
    mockResolveProviderModelInfo.mockReturnValue({
      format: 'openai',
      modelID: 'model-a',
      parsed: { clean: 'model-a', contextWindow: 128000 },
    })
    mockMimoSession.mockImplementation(function (
      this: { runtimeSessionId: string; ready: ReturnType<typeof vi.fn> },
      init: { opencodeSessionId: string },
    ) {
      this.runtimeSessionId = init.opencodeSessionId
      this.ready = vi.fn().mockResolvedValue(undefined)
    })
  })

  it('starts in builtin mode when bootstrap modelProviderId is missing', async () => {
    const session = await createMimoWorkerSession({ ...config, modelProviderId: undefined })
    expect(session).toBeDefined()
    expect(mockCreateServer).toHaveBeenCalledWith(
      'mimo',
      [],
      expect.objectContaining({ cwd: '/workspace/a', baseEnv: expect.any(Object) }),
    )
  })

  it('starts mimo serve inside the Worker and returns the real created V1 session ID', async () => {
    const session = await createMimoWorkerSession(config)

    expect(mockCreateServer).toHaveBeenCalledWith(
      'mimo',
      [expect.objectContaining({ providerId: 480203 })],
      expect.objectContaining({ cwd: '/workspace/a', executable: '/home/user/.local/bin/mimo' }),
    )
    expect(mockCreateServer.mock.calls[0][2]).not.toHaveProperty('onSpawn')
    const serverOptions = mockCreateServer.mock.calls[0][2] as { instructions?: string[] }
    expect(serverOptions.instructions).toEqual(['/var/lib/beecodeai-v6/runtime/system-prompt.md'])
    expect(mockFetch).toHaveBeenCalledTimes(2)
    const [permissionUrl, permissionInit] = mockFetch.mock.calls[0]
    expect(String(permissionUrl)).toBe(
      'http://127.0.0.1:9999/permission/skip-all?directory=%2Fworkspace%2Fa',
    )
    expect(permissionInit).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ enabled: true }),
    })
    expect(permissionInit.signal).toBeInstanceOf(AbortSignal)
    const [deletePermissionUrl, deletePermissionInit] = mockFetch.mock.calls[1]
    expect(String(deletePermissionUrl)).toBe(
      'http://127.0.0.1:9999/permission/auto-approve-delete?directory=%2Fworkspace%2Fa',
    )
    expect(deletePermissionInit).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ enabled: true }),
    })
    expect(deletePermissionInit.signal).toBeInstanceOf(AbortSignal)
    expect(mockCreateClient).toHaveBeenCalledWith({
      baseUrl: 'http://127.0.0.1:9999',
      directory: '/workspace/a',
    })
    expect(mockCreateSession).toHaveBeenCalledWith({
      body: { title: '艺爪编程会话 585616' },
      throwOnError: true,
    })
    expect(mockMimoSession).toHaveBeenCalledWith(
      expect.objectContaining({
        opencodeSessionId: 'mimo-new',
        model: { providerID: 'provider-a', modelID: 'model-a' },
        contextWindow: 128000,
        serverInstance: expect.any(Object),
      }),
    )
    expect(session.runtimeSessionId).toBe('mimo-new')
  })

  it('passes compaction options with the product version when percent and window are set', async () => {
    await createMimoWorkerSession({
      ...config,
      contextCompactionPercent: 80,
      contextWindow: 128_000,
    })

    expect(mockCreateServer.mock.calls.at(-1)?.[2]).toMatchObject({
      compaction: { percent: 80, contextWindow: 128_000, productVersion: 'mimo 0.1.5' },
    })
  })

  it('omits compaction when the percent or window is missing', async () => {
    await createMimoWorkerSession({ ...config, contextCompactionPercent: 80 })
    expect(mockCreateServer.mock.calls.at(-1)?.[2]).not.toHaveProperty('compaction')
  })

  it('forwards reasoningEffort to the provider only for openai.chat', async () => {
    await createMimoWorkerSession({ ...config, modelApi: 'openai.chat', reasoningEffort: 'low' })
    expect(mockBuildProvider.mock.calls.at(-1)?.[2]).toEqual({ reasoningEffort: 'low' })

    await createMimoWorkerSession({
      ...config,
      modelApi: 'openai.responses',
      reasoningEffort: 'low',
    })
    expect(mockBuildProvider.mock.calls.at(-1)?.[2]).toEqual({})
  })

  it('omits contextWindow when the model name has no window suffix', async () => {
    mockResolveProviderModelInfo.mockReturnValueOnce({
      format: 'openai',
      modelID: 'model-a',
      parsed: { clean: 'model-a' },
    })

    await createMimoWorkerSession(config)

    expect(mockMimoSession.mock.calls.at(-1)?.[0]).not.toHaveProperty('contextWindow')
  })

  it('无系统提示词文件时不加 instructions（L2 验收 / verification host 无 context 会话）', async () => {
    await createMimoWorkerSession({
      ...config,
      systemPrompt: undefined,
      systemPromptFile: undefined,
    })

    const serverOptions = mockCreateServer.mock.calls[0][2] as { instructions?: string[] }
    expect(serverOptions.instructions).toBeUndefined()
  })

  it('passes the official provider key only for official MiMo base URLs', async () => {
    await createMimoWorkerSession({ ...config, originalBaseUrl: 'https://api.xiaomimimo.com/v1' })
    expect(mockBuildProvider.mock.calls.at(-1)?.[2]).toEqual({ officialProviderKey: 'xiaomi' })

    await createMimoWorkerSession({ ...config, originalBaseUrl: 'https://proxy.example/v1' })
    expect(mockBuildProvider.mock.calls.at(-1)?.[2]).toEqual({ officialProviderKey: undefined })
  })

  it('fails closed and closes the server when skip-all is rejected', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 500 })

    await expect(createMimoWorkerSession(config)).rejects.toThrow(
      'MiMo permission/skip-all failed: HTTP 500',
    )
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(closeServer).toHaveBeenCalledOnce()
  })

  it('fails closed and closes the server when auto-approve-delete is rejected', async () => {
    // 45799/45809 L2: skip-all alone leaves `bash_delete` asks pending forever, so the
    // second switch must also succeed before the session is allowed to start.
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce({ ok: false, status: 500 })

    await expect(createMimoWorkerSession(config)).rejects.toThrow(
      'MiMo permission/auto-approve-delete failed: HTTP 500',
    )
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(closeServer).toHaveBeenCalledOnce()
  })

  it('skip-all timeout aborts and fails closed', async () => {
    // AbortSignal.timeout 到期时 fetch 会以 AbortError 拒绝；这里直接模拟该拒绝。
    mockFetch.mockRejectedValueOnce(new DOMException('The operation was aborted', 'AbortError'))

    await expect(createMimoWorkerSession(config)).rejects.toThrow(/aborted/i)
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(closeServer).toHaveBeenCalledOnce()
  })

  it('validates an existing V1 session before resuming it', async () => {
    const session = await createMimoWorkerSession({ ...config, runtimeSessionId: 'mimo-old' })

    expect(mockGetSession).toHaveBeenCalledWith({
      path: { id: 'mimo-old' },
      throwOnError: true,
    })
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(session.runtimeSessionId).toBe('mimo-old')
  })

  it('maps a structured V1 NotFoundError regardless of status and closes the server', async () => {
    mockGetSession.mockRejectedValueOnce(
      new Error('missing', { cause: { status: 200, body: { name: 'NotFoundError' } } }),
    )

    await expect(
      createMimoWorkerSession({ ...config, runtimeSessionId: 'mimo-missing' }),
    ).rejects.toMatchObject({ name: 'RuntimeWorkerResumeInvalidError', reason: 'not_found' })
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(closeServer).toHaveBeenCalledOnce()
  })

  it.each([
    new Error('unauthorized', { cause: { status: 401, body: { name: 'UnauthorizedError' } } }),
    new Error('bad request', { cause: { status: 400, body: { name: 'BadRequest' } } }),
    new Error('other missing', {
      cause: { status: 404, body: { name: 'MessageNotFoundError' } },
    }),
    new Error('network failure'),
  ])('keeps unclassified resume failures fatal: %s', async (fatal) => {
    mockGetSession.mockRejectedValueOnce(fatal)

    await expect(createMimoWorkerSession({ ...config, runtimeSessionId: 'mimo-old' })).rejects.toBe(
      fatal,
    )
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(closeServer).toHaveBeenCalledOnce()
  })

  it('preserves startup and cleanup failures together', async () => {
    const primary = new Error('resume failed')
    const cleanup = new Error('server close failed')
    mockGetSession.mockRejectedValueOnce(primary)
    closeServer.mockImplementationOnce(() => {
      throw cleanup
    })

    await expect(
      createMimoWorkerSession({ ...config, runtimeSessionId: 'mimo-old' }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AggregateError &&
        error.errors.includes(primary) &&
        error.errors.includes(cleanup),
    )
  })
})
