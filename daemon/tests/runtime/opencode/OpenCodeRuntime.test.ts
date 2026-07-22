/**
 * OpenCodeRuntime 单元测试 — canResume
 *
 * canResume 直接消费已从 DB 读取的 runtime session ID。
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

  it('runtime_session_id 非空 → true', async () => {
    const runtime = new OpenCodeRuntime()
    const result = await runtime.canResume('ses_abc', '/tmp/work')
    expect(result).toBe(true)
  })

  it('runtime_session_id 为空 → false', async () => {
    const runtime = new OpenCodeRuntime()
    const result = await runtime.canResume('', '/tmp/work')
    expect(result).toBe(false)
  })
})
