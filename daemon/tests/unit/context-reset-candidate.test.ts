/**
 * turn 终态候选：重置优先，其次按用量/压缩提醒（task 44793 / 44855 / 45318）。
 * 判定抽在 services/context-reset-candidate.ts，这里直接测它的行为。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeContextUsageResult } from '../../src/runtime/interface'
import { CONTEXT_RESET_REMINDER } from '../../src/services/context-reminder'
import { createContextResetCandidateHandler } from '../../src/services/context-reset-candidate'

const SESSION_ID = 44793

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

afterEach(() => {
  vi.restoreAllMocks()
})

function usage(percentage: number): RuntimeContextUsageResult {
  return {
    status: 'available',
    level: 'full',
    usage: { totalTokens: percentage * 10_000, maxTokens: 1_000_000, percentage },
  }
}

function setup(
  options: {
    usage?: RuntimeContextUsageResult | null
    resetRequested?: boolean
    resetError?: Error
    contextCompactionPercent?: number
    compactionCount?: number
  } = {},
) {
  let current: RuntimeContextUsageResult | null =
    options.usage === undefined ? usage(50) : options.usage
  let requested = options.resetRequested ?? false
  let compactionCount = options.compactionCount ?? 0
  const enqueueSessionNotice = vi.fn()
  const reset = vi.fn(async () => {
    if (options.resetError) throw options.resetError
  })
  const cleared = vi.fn(() => {
    requested = false
  })
  const entry = {
    session: {
      getContextUsage: current === null ? undefined : async () => current,
    },
    ...(options.contextCompactionPercent === undefined
      ? {}
      : { contextCompactionPercent: options.contextCompactionPercent }),
  }
  const candidate = createContextResetCandidateHandler({
    registry: {
      get: (sessionId) => (sessionId === SESSION_ID ? entry : undefined),
      isResetRequested: () => requested,
      clearResetRequested: cleared,
      enqueueSessionNotice,
      compactionCount: () => compactionCount,
    },
    reset,
  })
  return {
    candidate,
    reset,
    cleared,
    enqueueSessionNotice,
    setUsage(next: RuntimeContextUsageResult | null) {
      current = next
    },
    setCompactionCount(next: number) {
      compactionCount = next
    },
  }
}

describe('context reset candidate', () => {
  it('有标记 → 执行重置并清除标记', async () => {
    const { candidate, reset, cleared, enqueueSessionNotice } = setup({ resetRequested: true })
    candidate.handle(SESSION_ID, 'completed')
    await flush()

    expect(cleared).toHaveBeenCalledWith(SESSION_ID)
    expect(reset).toHaveBeenCalledWith(SESSION_ID)
    expect(enqueueSessionNotice).not.toHaveBeenCalled()
  })

  it('重置不看 turn outcome：出错的 turn 也执行', async () => {
    const { candidate, reset } = setup({ resetRequested: true })
    candidate.handle(SESSION_ID, 'turn-error')
    await flush()

    expect(reset).toHaveBeenCalledWith(SESSION_ID)
  })

  it('无标记且正常结束、用量达 30% → 入队系统提醒（文案逐字）', async () => {
    const { candidate, reset, enqueueSessionNotice } = setup({ usage: usage(30.3) })
    candidate.handle(SESSION_ID, 'completed')
    await flush()

    expect(reset).not.toHaveBeenCalled()
    expect(enqueueSessionNotice).toHaveBeenCalledWith(SESSION_ID, CONTEXT_RESET_REMINDER)
    expect(CONTEXT_RESET_REMINDER).toBe(
      '系统提示：如果你感到疲惫/思绪混乱/上下文太长/难以继续工作，需要重置时先发一条简短交接评论，再执行 beecodeai session reset 重置会话，结束本轮后生效。无需重置则忽略本提示。',
    )
  })

  it('DSH 50% → 提醒阈值为 30% 和 40%：29.9% 不提醒，30% 第一次，40% 第二次', async () => {
    const ctx = setup({ usage: usage(29.9), contextCompactionPercent: 50 })
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).not.toHaveBeenCalled()

    ctx.setUsage(usage(30))
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).toHaveBeenCalledTimes(1)

    ctx.setUsage(usage(39.9))
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).toHaveBeenCalledTimes(1)

    ctx.setUsage(usage(40))
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).toHaveBeenCalledTimes(2)
  })

  it('DSH 未配置（默认 60%）→ 提醒阈值为 36% 和 48%', async () => {
    const ctx = setup({ usage: usage(35.9), contextCompactionPercent: 60 })
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).not.toHaveBeenCalled()

    ctx.setUsage(usage(36))
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).toHaveBeenCalledTimes(1)

    ctx.setUsage(usage(48))
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).toHaveBeenCalledTimes(2)
  })

  it('Claude/80% → 提醒阈值为 48% 和 64%', async () => {
    const ctx = setup({ usage: usage(47.9), contextCompactionPercent: 80 })
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).not.toHaveBeenCalled()

    ctx.setUsage(usage(48))
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).toHaveBeenCalledTimes(1)

    ctx.setUsage(usage(64))
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).toHaveBeenCalledTimes(2)
  })

  it('一次 turn 跨过两个阈值只提醒一次', async () => {
    const ctx = setup({ usage: usage(45), contextCompactionPercent: 50 })
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).toHaveBeenCalledTimes(1)
  })

  it('出错的 turn 不提醒', async () => {
    const { candidate, enqueueSessionNotice } = setup({ usage: usage(60) })
    candidate.handle(SESSION_ID, 'turn-error')
    await flush()

    expect(enqueueSessionNotice).not.toHaveBeenCalled()
  })

  it('两次锚定提醒后，再涨 20 个百分点才提醒；回落不重复', async () => {
    const ctx = setup({ usage: usage(50) })
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).toHaveBeenCalledTimes(1)

    ctx.setUsage(usage(69))
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).toHaveBeenCalledTimes(1)

    ctx.setUsage(usage(70))
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).toHaveBeenCalledTimes(2)

    ctx.setUsage(usage(16))
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).toHaveBeenCalledTimes(2)
  })

  it('大幅回落后再涨回第一个阈值 → 重新提醒', async () => {
    const ctx = setup({ usage: usage(40), contextCompactionPercent: 50 })
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).toHaveBeenCalledTimes(1)

    ctx.setUsage(usage(20))
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).toHaveBeenCalledTimes(1)

    ctx.setUsage(usage(30))
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).toHaveBeenCalledTimes(2)
  })

  it('6408 第 2 周期：29.9% 不提醒；压缩后无主提醒 → 兜底；下一周期 30% 主提醒', async () => {
    const ctx = setup({ usage: usage(29.9), contextCompactionPercent: 50 })
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).not.toHaveBeenCalled()

    ctx.setUsage(usage(23.89))
    ctx.setCompactionCount(1)
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).toHaveBeenCalledTimes(1)

    ctx.setUsage(usage(24))
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).toHaveBeenCalledTimes(1)

    ctx.setUsage(usage(30))
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).toHaveBeenCalledTimes(2)

    // 本周期已有主提醒，再压缩不重复兜底
    ctx.setUsage(usage(23))
    ctx.setCompactionCount(2)
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).toHaveBeenCalledTimes(2)
  })

  it('重启/会话重开：当前压缩次数已为 4，第一次不补历史兜底；之后的增量才兜底', async () => {
    const ctx = setup({
      usage: usage(23),
      contextCompactionPercent: 50,
      compactionCount: 4,
    })
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).not.toHaveBeenCalled()

    ctx.setCompactionCount(5)
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).toHaveBeenCalledTimes(1)
  })

  it('未到阈值或用量不可得 → 不提醒', async () => {
    const low = setup({ usage: usage(29.9) })
    low.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(low.enqueueSessionNotice).not.toHaveBeenCalled()

    const unsupported = setup({ usage: null })
    unsupported.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(unsupported.enqueueSessionNotice).not.toHaveBeenCalled()
  })

  it('forget 后重新从当前用量开始计', async () => {
    const ctx = setup({ usage: usage(30) })
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).toHaveBeenCalledTimes(1)

    ctx.setUsage(usage(32))
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).toHaveBeenCalledTimes(1)

    ctx.candidate.forget(SESSION_ID)
    ctx.candidate.handle(SESSION_ID, 'completed')
    await flush()
    expect(ctx.enqueueSessionNotice).toHaveBeenCalledTimes(2)
  })

  it('重置失败只记日志，不抛出', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { candidate } = setup({ resetRequested: true, resetError: new Error('server down') })
    candidate.handle(SESSION_ID, 'completed')
    await flush()
    await flush()

    expect(error).toHaveBeenCalledWith('[context-reset] request failed', expect.any(Error))
  })

  it('会话未注册时直接跳过', async () => {
    const { candidate, reset, enqueueSessionNotice } = setup({ resetRequested: true })
    candidate.handle(999, 'completed')
    await flush()

    expect(reset).not.toHaveBeenCalled()
    expect(enqueueSessionNotice).not.toHaveBeenCalled()
  })
})
