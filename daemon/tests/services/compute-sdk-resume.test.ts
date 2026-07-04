/**
 * computeSdkResume 单元测试
 *
 * 验证 computeSdkResume 委托给 RuntimeManager 中已注册的 runtime.canResume()：
 *  - Codex/Claude/OpenCode: 均委托给对应 runtime.canResume()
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

  // ─── 通用委托路径（Codex / OpenCode / Claude 共享）───

  it.each(['codex', 'opencode', 'claude'])('%s: 委托给 runtime.canResume → true', async (rt) => {
    mockCanResume.mockResolvedValue(true)
    mockGetRuntime.mockReturnValue({ canResume: mockCanResume })

    const result = await computeSdkResume({} as never, 's1', '/work', rt)
    expect(result).toBe(true)
    expect(mockCanResume).toHaveBeenCalledWith('s1', '/work')
  })

  it.each(['codex', 'opencode', 'claude'])('%s: 委托给 runtime.canResume → false', async (rt) => {
    mockCanResume.mockResolvedValue(false)
    mockGetRuntime.mockReturnValue({ canResume: mockCanResume })

    const result = await computeSdkResume({} as never, 's1', '/work', rt)
    expect(result).toBe(false)
  })

  it('runtime 未注册 → fallback false', async () => {
    mockGetRuntime.mockReturnValue(undefined)

    const result = await computeSdkResume({} as never, 's1', '/work', 'codex')
    expect(result).toBe(false)
  })

  it('runtime 无 canResume 方法 → fallback false', async () => {
    mockGetRuntime.mockReturnValue({}) // no canResume

    const result = await computeSdkResume({} as never, 's1', '/work', 'codex')
    expect(result).toBe(false)
  })
})
