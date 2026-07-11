/**
 * session-anchor 单元测试
 *
 * 验证增量订阅锚点从 sessionStore 的本地 lastSeq 水位取增量起点，
 * 不再依赖旧协议的 lastUUID。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const sessionStoreMock = {
  lastSeq: {} as Record<string, number>,
}

vi.mock('@/services/session-store.js', () => ({
  useSessionStore: {
    getState: () => sessionStoreMock,
  },
}))

beforeEach(() => {
  sessionStoreMock.lastSeq = {}
})

describe('getIncrementalAnchor', () => {
  it('从未订阅过 → 返回 lastSeq: 0', async () => {
    const { getIncrementalAnchor } = await import('@/utils/session-anchor.js')
    expect(getIncrementalAnchor('sess-x')).toEqual({ lastSeq: 0 })
  })

  it('已收到部分消息 → 返回本地记录的最大 seq', async () => {
    const { getIncrementalAnchor } = await import('@/utils/session-anchor.js')
    sessionStoreMock.lastSeq['sess-x'] = 17
    expect(getIncrementalAnchor('sess-x')).toEqual({ lastSeq: 17 })
  })

  it('不同 session 之间互不影响', async () => {
    const { getIncrementalAnchor } = await import('@/utils/session-anchor.js')
    sessionStoreMock.lastSeq.a = 5
    sessionStoreMock.lastSeq.b = 9
    expect(getIncrementalAnchor('a')).toEqual({ lastSeq: 5 })
    expect(getIncrementalAnchor('b')).toEqual({ lastSeq: 9 })
  })
})
