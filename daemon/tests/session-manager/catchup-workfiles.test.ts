import { describe, expect, it, vi } from 'vitest'
import { EventAdmissionCoordinator } from '../../src/session-manager/event-admission-coordinator'
import { catchUpPageSchema } from '../../src/session-manager/server-client-contract'

const basePage = {
  agentIds: [1],
  items: [],
  readThroughEventId: 10,
  hasMore: false,
}

describe('catch-up workfile 元数据', () => {
  it('接受可选的 workfiles 数组（旧 Server 缺席时为 undefined）', () => {
    const withWorkfiles = catchUpPageSchema.parse({
      ...basePage,
      workfiles: [{ ref: 'mention://workfile/12/345.gz', canonicalPath: '/data/a.gz' }],
    })
    expect(withWorkfiles.workfiles).toEqual([
      { ref: 'mention://workfile/12/345.gz', canonicalPath: '/data/a.gz' },
    ])
    expect(catchUpPageSchema.parse(basePage).workfiles).toBeUndefined()
  })

  it('registerPage 把 workfiles 交给投递上下文', () => {
    const onWorkfiles = vi.fn()
    const coordinator = new EventAdmissionCoordinator({
      persistedCursor: () => 0,
      fetchPage: async () => {
        throw new Error('not used')
      },
      queueForSession: () => undefined,
      onWorkfiles,
    })
    coordinator.registerPage(7, {
      agentIds: [1],
      workfiles: [{ ref: 'mention://workfile/12/345.gz', canonicalPath: '/data/a.gz' }],
    })
    expect(onWorkfiles).toHaveBeenCalledWith(7, [
      { ref: 'mention://workfile/12/345.gz', canonicalPath: '/data/a.gz' },
    ])
  })
})
