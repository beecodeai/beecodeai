/**
 * subscription-registry 单元测试
 *
 * 验证订阅注册表的 register/unregister/update 行为，用于断联恢复。
 */

import { beforeEach, describe, expect, it } from 'vitest'

import { subscriptionRegistry } from '@/services/subscription-registry.js'

describe('SubscriptionRegistry', () => {
  beforeEach(() => {
    subscriptionRegistry.clear()
  })

  it('registerTask / unregisterTask', () => {
    subscriptionRegistry.registerTask('task-1', 100)
    expect(subscriptionRegistry.hasTask('task-1')).toBe(true)
    expect(subscriptionRegistry.getTaskSubscriptions()).toEqual([
      { taskId: 'task-1', lastEventId: 100 },
    ])
    subscriptionRegistry.unregisterTask('task-1')
    expect(subscriptionRegistry.hasTask('task-1')).toBe(false)
    expect(subscriptionRegistry.getTaskSubscriptions()).toEqual([])
  })

  it('updateTaskLastEventId 只增不减', () => {
    subscriptionRegistry.registerTask('task-1', 100)
    subscriptionRegistry.updateTaskLastEventId('task-1', 50) // 应忽略
    expect(subscriptionRegistry.getTaskSubscriptions()[0]?.lastEventId).toBe(100)
    subscriptionRegistry.updateTaskLastEventId('task-1', 150) // 应更新
    expect(subscriptionRegistry.getTaskSubscriptions()[0]?.lastEventId).toBe(150)
  })

  it('updateTaskLastEventId 对未注册的 task 不创建条目', () => {
    subscriptionRegistry.updateTaskLastEventId('task-x', 200)
    expect(subscriptionRegistry.hasTask('task-x')).toBe(false)
    expect(subscriptionRegistry.getTaskSubscriptions()).toEqual([])
  })

  it('registerSession / unregisterSession', () => {
    subscriptionRegistry.registerSession('session-1')
    expect(subscriptionRegistry.hasSession('session-1')).toBe(true)
    expect(subscriptionRegistry.getSessionSubscriptions()).toEqual(['session-1'])
    subscriptionRegistry.unregisterSession('session-1')
    expect(subscriptionRegistry.hasSession('session-1')).toBe(false)
    expect(subscriptionRegistry.getSessionSubscriptions()).toEqual([])
  })

  it('重复 register 同一个 session 幂等（不产生重复）', () => {
    subscriptionRegistry.registerSession('session-1')
    subscriptionRegistry.registerSession('session-1')
    expect(subscriptionRegistry.getSessionSubscriptions()).toEqual(['session-1'])
  })

  it('clear 清空所有', () => {
    subscriptionRegistry.registerTask('task-1', 100)
    subscriptionRegistry.registerSession('session-1')
    subscriptionRegistry.clear()
    expect(subscriptionRegistry.getTaskSubscriptions()).toEqual([])
    expect(subscriptionRegistry.getSessionSubscriptions()).toEqual([])
    expect(subscriptionRegistry.hasTask('task-1')).toBe(false)
    expect(subscriptionRegistry.hasSession('session-1')).toBe(false)
  })

  it('unregister 未注册的项不抛错', () => {
    expect(() => subscriptionRegistry.unregisterTask('unknown')).not.toThrow()
    expect(() => subscriptionRegistry.unregisterSession('unknown')).not.toThrow()
  })
})
