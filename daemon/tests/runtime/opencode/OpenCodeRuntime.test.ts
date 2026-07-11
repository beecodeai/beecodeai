/**
 * OpenCodeRuntime 单元测试 — canResume
 *
 * canResume 改为纯 DB 判断：runtime_session_id 非空且 ended_reason != 'abandoned'。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mockGetSession } = vi.hoisted(() => ({
  mockGetSession: vi.fn(),
}))

vi.mock('../../../src/db/database.js', () => ({
  getDatabase: vi.fn(() => ({})),
}))

vi.mock('../../../src/db/sessions.js', () => ({
  getSession: (...args: unknown[]) => mockGetSession(...args),
}))

import { OpenCodeRuntime } from '../../../src/runtime/opencode/OpenCodeRuntime'

describe('OpenCodeRuntime.canResume', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('runtime_session_id 非空且 ended_reason 非 abandoned → true', async () => {
    mockGetSession.mockReturnValue({
      runtime_session_id: 'ses_abc',
      ended_reason: null,
    })
    const runtime = new OpenCodeRuntime()
    const result = await runtime.canResume('daemon-s1', '/tmp/work')
    expect(result).toBe(true)
  })

  it('DB 中无 runtime_session_id → false', async () => {
    mockGetSession.mockReturnValue({ runtime_session_id: null })
    const runtime = new OpenCodeRuntime()
    const result = await runtime.canResume('daemon-s1', '/tmp/work')
    expect(result).toBe(false)
  })

  it('sessionRow 不存在 → false', async () => {
    mockGetSession.mockReturnValue(undefined)
    const runtime = new OpenCodeRuntime()
    const result = await runtime.canResume('daemon-s1', '/tmp/work')
    expect(result).toBe(false)
  })

  it('ended_reason 为 abandoned → false', async () => {
    mockGetSession.mockReturnValue({
      runtime_session_id: 'ses_abc',
      ended_reason: 'abandoned',
    })
    const runtime = new OpenCodeRuntime()
    const result = await runtime.canResume('daemon-s1', '/tmp/work')
    expect(result).toBe(false)
  })
})
