/**
 * OpenCodeRuntime 单元测试 — canResume
 *
 * 验证 canResume 通过 opencode server API 验证 session 存在性。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

// ─── hoisted mocks（vi.hoisted 保证在 vi.mock 工厂之前可用）──────────

const { mockGetSession, mockGetOpencodeServerUrl, mockCreateOpencodeClient, mockSessionGet } =
  vi.hoisted(() => ({
    mockGetSession: vi.fn(),
    mockGetOpencodeServerUrl: vi.fn(),
    mockCreateOpencodeClient: vi.fn(),
    mockSessionGet: vi.fn(),
  }))

vi.mock('../../../src/db/database.js', () => ({
  getDatabase: vi.fn(() => ({})),
}))

vi.mock('../../../src/db/sessions.js', () => ({
  getSession: (...args: unknown[]) => mockGetSession(...args),
}))

vi.mock('../../../src/services/opencode-server.js', () => ({
  getOpencodeServerUrl: (...args: unknown[]) => mockGetOpencodeServerUrl(...args),
}))

vi.mock('@opencode-ai/sdk', () => ({
  createOpencodeClient: (...args: unknown[]) => mockCreateOpencodeClient(...args),
}))

import { OpenCodeRuntime } from '../../../src/runtime/opencode/OpenCodeRuntime'

describe('OpenCodeRuntime.canResume', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetOpencodeServerUrl.mockResolvedValue('http://localhost:9999')
  })

  it('DB 中无 runtime_session_id → false', async () => {
    mockGetSession.mockReturnValue({ runtime_session_id: null })
    const runtime = new OpenCodeRuntime()
    const result = await runtime.canResume('daemon-s1', '/tmp/work')
    expect(result).toBe(false)
  })

  it('DB session 不存在 → false', async () => {
    mockGetSession.mockReturnValue(undefined)
    const runtime = new OpenCodeRuntime()
    const result = await runtime.canResume('daemon-s1', '/tmp/work')
    expect(result).toBe(false)
  })

  it('server 端 session 存在 → true', async () => {
    mockGetSession.mockReturnValue({ runtime_session_id: 'ses_abc' })
    mockCreateOpencodeClient.mockReturnValue({
      session: { get: mockSessionGet },
    })
    mockSessionGet.mockResolvedValue({ data: { id: 'ses_abc' } })

    const runtime = new OpenCodeRuntime()
    const result = await runtime.canResume('daemon-s1', '/tmp/work')
    expect(result).toBe(true)
    expect(mockSessionGet).toHaveBeenCalledWith({ path: { id: 'ses_abc' } })
  })

  it('server 端 session 不存在（daemon 重启后） → false', async () => {
    mockGetSession.mockReturnValue({ runtime_session_id: 'ses_stale' })
    mockCreateOpencodeClient.mockReturnValue({
      session: { get: mockSessionGet },
    })
    mockSessionGet.mockRejectedValue(new Error('Not Found'))

    const runtime = new OpenCodeRuntime()
    const result = await runtime.canResume('daemon-s1', '/tmp/work')
    expect(result).toBe(false)
    expect(mockSessionGet).toHaveBeenCalledWith({ path: { id: 'ses_stale' } })
  })

  it('getOpencodeServerUrl 抛错 → false（优雅降级）', async () => {
    mockGetSession.mockReturnValue({ runtime_session_id: 'ses_abc' })
    mockGetOpencodeServerUrl.mockRejectedValue(new Error('Server not started'))

    const runtime = new OpenCodeRuntime()
    const result = await runtime.canResume('daemon-s1', '/tmp/work')
    expect(result).toBe(false)
  })
})
