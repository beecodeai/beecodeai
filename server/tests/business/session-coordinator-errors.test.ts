import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionCoordinator } from '../../src/session-coordinator.js'

/**
 * 会话调度器的 fire-and-forget 路径：DB 查询失败必须在内部收口。
 * 这些调用来自 daemon 注册/重连与会话收尾，冒出去的 rejection 会直接落到进程级 handler。
 */
function failingDb() {
  const chain = {
    from: () => ({
      where: () => Promise.reject(new Error('db down')),
      innerJoin: () => ({
        where: () => Promise.reject(new Error('db down')),
      }),
    }),
  }
  return { select: () => chain } as never
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('session coordinator error containment', () => {
  it('does not let enqueueComputer/recoverComputer reject into the caller', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const coordinator = new SessionCoordinator(failingDb(), {} as never)

    expect(() => coordinator.enqueueComputer(1)).not.toThrow()
    expect(() => coordinator.recoverComputer(1)).not.toThrow()
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(warn).toHaveBeenCalledWith(
      '[catch]',
      expect.objectContaining({ scope: 'session-coordinator.query' }),
    )
    await coordinator.stop()
  })

  it('returns instead of rejecting when endSession cannot read the session row', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const coordinator = new SessionCoordinator(failingDb(), {} as never)

    await expect(coordinator.endSession(1, 'close', 'req')).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledWith(
      '[catch]',
      expect.objectContaining({ scope: 'session-coordinator.endSession' }),
    )
    await coordinator.stop()
  })
})
