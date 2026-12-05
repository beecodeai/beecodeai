import { describe, expect, it } from 'vitest'
import { shouldResetSessionsOnReopen } from '../../src/session-planner.js'

const TTL_SECONDS = 10 * 60
const AT = 1_000_000_000

describe('shouldResetSessionsOnReopen', () => {
  it('关闭满清理窗口才重置，边界按 >=', () => {
    expect(
      shouldResetSessionsOnReopen(
        { status: 'closed', closedAt: AT - TTL_SECONDS * 1000 },
        AT,
        TTL_SECONDS,
      ),
    ).toBe(true)
    expect(
      shouldResetSessionsOnReopen(
        { status: 'closed', closedAt: AT - TTL_SECONDS * 1000 + 1 },
        AT,
        TTL_SECONDS,
      ),
    ).toBe(false)
  })

  it('任务未关闭、closedAt 缺失、TTL 关闭或非法都不重置', () => {
    expect(
      shouldResetSessionsOnReopen(
        { status: 'open', closedAt: AT - TTL_SECONDS * 1000 },
        AT,
        TTL_SECONDS,
      ),
    ).toBe(false)
    expect(shouldResetSessionsOnReopen({ status: 'closed', closedAt: null }, AT, TTL_SECONDS)).toBe(
      false,
    )
    expect(
      shouldResetSessionsOnReopen({ status: 'closed', closedAt: AT - TTL_SECONDS * 1000 }, AT, 0),
    ).toBe(false)
    expect(
      shouldResetSessionsOnReopen({ status: 'closed', closedAt: AT - TTL_SECONDS * 1000 }, AT, -1),
    ).toBe(false)
  })
})
