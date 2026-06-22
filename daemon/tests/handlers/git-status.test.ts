/**
 * session/gitStatus 测试 — 获取 session 工作目录的 Git 状态
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/db/database.js', () => ({
  getDatabase: vi.fn(() => ({})),
}))

vi.mock('../../src/db/sessions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/sessions.js')>()
  return {
    ...actual,
    getSession: vi.fn(),
  }
})

vi.mock('../../src/handlers/git-status.js', () => ({
  getGitInfo: vi.fn(),
}))

import { getSession } from '../../src/db/sessions'
import { getGitInfo } from '../../src/handlers/git-status'
import { handleSessionGitStatus } from '../../src/handlers/session'
import type { HandlerCtx } from '../../src/rpc'
import { RpcError } from '../../src/rpc'
import type { SessionRegistry } from '../../src/session/registry'

function makeCtx(): HandlerCtx {
  return {
    registry: {} as SessionRegistry,
    requestId: 'test-request-id',
  }
}

describe('handleSessionGitStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('缺少 session_id 时抛 InvalidParams', async () => {
    await expect(handleSessionGitStatus(makeCtx(), {})).rejects.toBeInstanceOf(RpcError)
  })

  it('Session 不存在时抛 SessionNotFound', async () => {
    vi.mocked(getSession).mockReturnValue(undefined)
    await expect(
      handleSessionGitStatus(makeCtx(), { session_id: 'nonexistent' }),
    ).rejects.toMatchObject({
      code: 'SessionNotFound',
    })
  })

  it('Session workdir 无 .git 时返回 null gitInfo', async () => {
    vi.mocked(getSession).mockReturnValue({
      id: 's1',
      task_id: 't1',
      agent_id: 'a1',
      workdir: '/tmp/test',
      ended_at: null,
      created_at: Date.now(),
    } as any)
    vi.mocked(getGitInfo).mockReturnValue(undefined)

    const result = (await handleSessionGitStatus(makeCtx(), { session_id: 's1' })) as {
      gitInfo: unknown
    }
    expect(result.gitInfo).toBeNull()
  })

  it('正常返回 gitInfo', async () => {
    vi.mocked(getSession).mockReturnValue({
      id: 's1',
      task_id: 't1',
      agent_id: 'a1',
      workdir: '/tmp/test',
      ended_at: null,
      created_at: Date.now(),
    } as any)
    vi.mocked(getGitInfo).mockReturnValue({
      branch: 'main',
      isClean: true,
      statusText: '',
    })

    const result = (await handleSessionGitStatus(makeCtx(), { session_id: 's1' })) as {
      gitInfo: { branch: string; isClean: boolean; statusText: string }
    }
    expect(result.gitInfo).toEqual({
      branch: 'main',
      isClean: true,
      statusText: '',
    })
  })
})
