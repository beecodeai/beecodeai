/**
 * computeSdkResume 单元测试
 *
 * 验证 computeSdkResume 委托给 RuntimeManager 中已注册的 runtime.canResume()：
 *  - managed Worker runtimes (including Codex): 信任持久化 ID，在 Worker startup 内严格验证
 *  - 未注册或无 canResume 方法: fallback false
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MANAGED_RUNTIME_TYPES } from '../../src/runtime/managed-runtime-manifest'

// ─── mock RuntimeManager ───────────────────────────────────────────────

const mockCanResume = vi.fn()
const mockGetRuntime = vi.fn()

vi.mock('../../src/runtime/manager.js', () => ({
  getRuntimeManager: () => ({
    getRuntime: mockGetRuntime,
  }),
  RUNTIME_TYPES: ['claude', 'codex', 'opencode'],
  RuntimeManager: class {},
}))

// ─── SUT ───────────────────────────────────────────────────────────────

import { computeSdkResume } from '../../src/services/session-lifecycle'

describe('computeSdkResume', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('DB 中没有 runtime session ID → 不调用 runtime，走新建路径', async () => {
    mockGetRuntime.mockReturnValue({ canResume: mockCanResume })

    const result = await computeSdkResume(null, '/work', 'claude', 'task-1')

    expect(result).toBe(false)
    expect(mockCanResume).not.toHaveBeenCalled()
  })

  it('Pi trusts the persisted runtime session ID without loading SDK canResume', async () => {
    mockGetRuntime.mockReturnValue({ canResume: mockCanResume })

    await expect(computeSdkResume('pi-existing', '/work', 'pi', 'task-1')).resolves.toBe(true)
    expect(mockGetRuntime).not.toHaveBeenCalled()
    expect(mockCanResume).not.toHaveBeenCalled()
  })

  it('OpenCode trusts the persisted V2 session ID and defers actual resume validation to its Worker', async () => {
    mockGetRuntime.mockReturnValue({ canResume: mockCanResume })

    await expect(
      computeSdkResume('opencode-existing', '/work', 'opencode', 'task-1'),
    ).resolves.toBe(true)

    expect(mockGetRuntime).not.toHaveBeenCalled()
    expect(mockCanResume).not.toHaveBeenCalled()
  })

  it('Claude trusts the persisted ID and defers strict resume validation to its Worker', async () => {
    mockGetRuntime.mockReturnValue({ canResume: mockCanResume })

    await expect(computeSdkResume('claude-existing', '/work', 'claude', 'task-1')).resolves.toBe(
      true,
    )

    expect(mockGetRuntime).not.toHaveBeenCalled()
    expect(mockCanResume).not.toHaveBeenCalled()
  })

  it('Codex trusts the persisted thread ID without starting a probe app-server', async () => {
    mockGetRuntime.mockReturnValue({ canResume: mockCanResume })

    await expect(computeSdkResume('codex-thread', '/work', 'codex', 'task-1')).resolves.toBe(true)

    expect(mockGetRuntime).not.toHaveBeenCalled()
    expect(mockCanResume).not.toHaveBeenCalled()
  })

  it('Goose trusts the persisted runtime session ID (managed Worker handles session/load)', async () => {
    mockGetRuntime.mockReturnValue({ canResume: mockCanResume })

    await expect(computeSdkResume('goose-existing', '/work', 'goose', 'task-1')).resolves.toBe(true)

    expect(mockGetRuntime).not.toHaveBeenCalled()
    expect(mockCanResume).not.toHaveBeenCalled()
  })

  it('Qwen trusts the persisted ID and defers real --resume validation to its Worker', async () => {
    await expect(
      computeSdkResume('11111111-1111-4111-8111-111111111111', '/work', 'qwencode', 'task-1'),
    ).resolves.toBe(true)

    expect(mockGetRuntime).not.toHaveBeenCalled()
    expect(mockCanResume).not.toHaveBeenCalled()
  })

  it.each(
    MANAGED_RUNTIME_TYPES,
  )('%s uses the managed resume path without loading a daemon-local Runtime', async (runtimeType) => {
    await expect(
      computeSdkResume(`${runtimeType}-existing`, '/work', runtimeType, 'task-1'),
    ).resolves.toBe(true)

    expect(mockGetRuntime).not.toHaveBeenCalled()
    expect(mockCanResume).not.toHaveBeenCalled()
  })
})
