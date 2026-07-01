/**
 * computeSdkResume 单元测试
 *
 * 验证 isResume 信号源与各 runtime 的真实 SDK resume 决策同源：
 *  - Codex/OpenCode：runtime_session_id 存在 = resume
 *  - Claude/V2：transcript 文件存在 = resume
 *  - 失败兜底：false（保守，当作新 session 输出 header）
 */

import { getSessionInfo } from '@anthropic-ai/claude-agent-sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// mock SDK getSessionInfo
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  getSessionInfo: vi.fn(),
}))

// mock DB getSession
const mockGetSession = vi.fn()
vi.mock('../../src/db/sessions.js', () => ({
  getSession: (...args: unknown[]) => mockGetSession(...args),
  getLastConsumedEventId: vi.fn(() => 0),
  updateConsumedEventId: vi.fn(),
  openSession: vi.fn(),
  closeSession: vi.fn(),
  updateRuntimeSessionId: vi.fn(),
}))

import { computeSdkResume } from '../../src/services/session-lifecycle'

// mock DB handle
const db = {} as ReturnType<typeof import('../../src/db/database.js').getDatabase>

describe('computeSdkResume', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  // ─── Codex/OpenCode 路径 ───

  it('Codex: runtime_session_id 存在 → resume=true', async () => {
    mockGetSession.mockReturnValue({ runtime_session_id: 'thread-123' })
    const result = await computeSdkResume(db, 's1', '/work', 'codex')
    expect(result).toBe(true)
  })

  it('Codex: runtime_session_id 为 null → resume=false', async () => {
    mockGetSession.mockReturnValue({ runtime_session_id: null })
    const result = await computeSdkResume(db, 's1', '/work', 'codex')
    expect(result).toBe(false)
  })

  it('Codex: session 不存在 → resume=false', async () => {
    mockGetSession.mockReturnValue(undefined)
    const result = await computeSdkResume(db, 's1', '/work', 'codex')
    expect(result).toBe(false)
  })

  it('OpenCode: runtime_session_id 存在 → resume=true', async () => {
    mockGetSession.mockReturnValue({ runtime_session_id: 'opencode-session-456' })
    const result = await computeSdkResume(db, 's2', '/work', 'opencode')
    expect(result).toBe(true)
  })

  it('OpenCode: runtime_session_id 为 null → resume=false', async () => {
    mockGetSession.mockReturnValue({ runtime_session_id: null })
    const result = await computeSdkResume(db, 's2', '/work', 'opencode')
    expect(result).toBe(false)
  })

  // ─── Claude 路径 ───

  it('Claude: transcript 存在 → resume=true', async () => {
    vi.mocked(getSessionInfo).mockResolvedValue({ sessionId: 's3' } as Awaited<
      ReturnType<typeof getSessionInfo>
    >)
    const result = await computeSdkResume(db, 's3', '/work', 'claude')
    expect(result).toBe(true)
    expect(getSessionInfo).toHaveBeenCalledWith('s3', { dir: '/work' })
  })

  it('Claude: transcript 不存在 → resume=false', async () => {
    vi.mocked(getSessionInfo).mockResolvedValue(
      undefined as unknown as Awaited<ReturnType<typeof getSessionInfo>>,
    )
    const result = await computeSdkResume(db, 's3', '/work', 'claude')
    expect(result).toBe(false)
  })

  it('Claude: getSessionInfo 抛错 → 兜底 false', async () => {
    vi.mocked(getSessionInfo).mockRejectedValue(new Error('ENOENT'))
    const result = await computeSdkResume(db, 's3', '/work', 'claude')
    expect(result).toBe(false)
  })

  it('ClaudeV2: transcript 存在 → resume=true（与 Claude 默认同源）', async () => {
    vi.mocked(getSessionInfo).mockResolvedValue({ sessionId: 's4' } as Awaited<
      ReturnType<typeof getSessionInfo>
    >)
    const result = await computeSdkResume(db, 's4', '/work', 'claude')
    expect(result).toBe(true)
    // ClaudeV2 路径也走同一个分支（非 codex/opencode）→ 共享同源检测
  })

  it('ClaudeV2: transcript 不存在（workdir 变更场景）→ resume=false', async () => {
    // 模拟 workdir 变更后 transcript 找不到
    vi.mocked(getSessionInfo).mockResolvedValue(
      undefined as unknown as Awaited<ReturnType<typeof getSessionInfo>>,
    )
    const result = await computeSdkResume(db, 's5', '/new-workdir', 'claude')
    // 在旧 workdir 的 transcript 在新 workdir 找不到 → isResume=false → 输出 header
    // 避免 Agent 在 SDK 新建 session（无历史）时连任务 header 都丢失
    expect(result).toBe(false)
  })
})
