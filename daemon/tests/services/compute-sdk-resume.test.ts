/**
 * computeSdkResume 单元测试
 *
 * 验证 computeSdkResume 委托给 RuntimeManager 中已注册的 runtime.canResume()：
 *  - Codex: 委托给 runtime.canResume()
 *  - managed Worker runtimes: 信任持久化 ID，在 Worker /start 内严格验证
 *  - 未注册或无 canResume 方法: fallback false
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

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

  // ─── daemon-local 委托路径 ───

  it('codex: 委托给 runtime.canResume → true', async () => {
    mockCanResume.mockResolvedValue(true)
    mockGetRuntime.mockReturnValue({ canResume: mockCanResume })

    const result = await computeSdkResume('runtime-1', '/work', 'codex', 'task-1')
    expect(result).toBe(true)
    expect(mockCanResume).toHaveBeenCalledWith('runtime-1', '/work', 'task-1')
  })

  it('codex: 委托给 runtime.canResume → false', async () => {
    mockCanResume.mockResolvedValue(false)
    mockGetRuntime.mockReturnValue({ canResume: mockCanResume })

    const result = await computeSdkResume('runtime-1', '/work', 'codex', 'task-1')
    expect(result).toBe(false)
  })

  it('runtime 未注册 → fallback false', async () => {
    mockGetRuntime.mockReturnValue(undefined)

    const result = await computeSdkResume('runtime-1', '/work', 'codex')
    expect(result).toBe(false)
  })

  it('runtime 无 canResume 方法 → fallback false', async () => {
    mockGetRuntime.mockReturnValue({}) // no canResume

    const result = await computeSdkResume('runtime-1', '/work', 'codex')
    expect(result).toBe(false)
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
})
