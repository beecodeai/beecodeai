/**
 * computeSdkResume 单元测试
 *
 * 验证 computeSdkResume 委托给 RuntimeManager 中已注册的 runtime.canResume()：
 *  - Codex: 硬编码 false（per-session 进程，重启必丢）
 *  - Claude/OpenCode: 委托给对应 runtime.canResume()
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

  // ─── Codex 路径 ───

  it('Codex: 硬编码 false（per-session 进程，重启必丢）', async () => {
    const result = await computeSdkResume({} as never, 's1', '/work', 'codex')
    expect(result).toBe(false)
  })

  // ─── Claude 路径 ───

  it('Claude: 委托给 ClaudeRuntime.canResume → true', async () => {
    mockCanResume.mockResolvedValue(true)
    mockGetRuntime.mockReturnValue({ canResume: mockCanResume })

    const result = await computeSdkResume({} as never, 's3', '/work', 'claude')
    expect(result).toBe(true)
  })

  it('Claude: 委托给 ClaudeRuntime.canResume → false', async () => {
    mockCanResume.mockResolvedValue(false)
    mockGetRuntime.mockReturnValue({ canResume: mockCanResume })

    const result = await computeSdkResume({} as never, 's3', '/work', 'claude')
    expect(result).toBe(false)
  })

  it('Claude: runtime 未注册 → fallback false', async () => {
    mockGetRuntime.mockReturnValue(undefined)

    const result = await computeSdkResume({} as never, 's3', '/work', 'claude')
    expect(result).toBe(false)
  })

  it('Claude: runtime 无 canResume 方法 → fallback false', async () => {
    mockGetRuntime.mockReturnValue({}) // no canResume

    const result = await computeSdkResume({} as never, 's3', '/work', 'claude')
    expect(result).toBe(false)
  })

  // ─── OpenCode 路径 ───

  it('OpenCode: 委托给 OpenCodeRuntime.canResume → true（server 端 session 存在）', async () => {
    mockCanResume.mockResolvedValue(true)
    mockGetRuntime.mockReturnValue({ canResume: mockCanResume })

    const result = await computeSdkResume({} as never, 's2', '/work', 'opencode')
    expect(result).toBe(true)
  })

  it('OpenCode: 委托给 OpenCodeRuntime.canResume → false（server 端 session 不存在）', async () => {
    mockCanResume.mockResolvedValue(false)
    mockGetRuntime.mockReturnValue({ canResume: mockCanResume })

    const result = await computeSdkResume({} as never, 's2', '/work', 'opencode')
    expect(result).toBe(false)
  })

  it('OpenCode: runtime 未注册 → fallback false', async () => {
    mockGetRuntime.mockReturnValue(undefined)

    const result = await computeSdkResume({} as never, 's2', '/work', 'opencode')
    expect(result).toBe(false)
  })
})
