import { describe, expect, it } from 'vitest'
import {
  isProgramTokenMethod,
  METHOD_POLICY,
  PROGRAM_TOKEN_METHODS,
} from '../../src/method-policy.js'
import { SERVER_METHODS } from '../../src/methods.js'

describe('程序令牌白名单契约', () => {
  it('是穷举的 28 个任务协作方法', () => {
    expect(PROGRAM_TOKEN_METHODS.size).toBe(28)
    expect([...PROGRAM_TOKEN_METHODS].sort()).toEqual(
      [
        'agent/get',
        'agent/list',
        'attachment/get',
        'attachment/upload',
        'comment/create',
        'computer/get',
        'computer/list',
        'pullRequest/list',
        'pullRequest/view',
        'repo/get',
        'repo/list',
        'task/close',
        'task/create',
        'task/get',
        'task/getLatestRecurringInstance',
        'task/getEvents',
        'task/list',
        'task/reopen',
        'task/search',
        'task/setAutoFollowUp',
        'task/setOwner',
        'task/setParent',
        'task/setPinned',
        'task/setWatching',
        'task/trigger',
        'task/update',
        'team/get',
        'team/list',
      ].sort(),
    )
  })

  it('每个白名单方法都有访问策略；人员目录与凭证/账号/创建类方法不在白名单', () => {
    for (const method of PROGRAM_TOKEN_METHODS)
      expect(METHOD_POLICY[method as keyof typeof METHOD_POLICY], method).toBeDefined()
    for (const method of [
      'user/list',
      'user/get',
      'credential/reveal',
      'credential/create',
      'team/create',
      'repo/create',
      'programToken/create',
      'auth/me',
      'session/list',
      'workfile/create',
    ])
      expect(isProgramTokenMethod(method), method).toBe(false)
    expect(SERVER_METHODS).toContain('task/create')
  })

  it('判定接受运行时字符串', () => {
    expect(isProgramTokenMethod('task/create')).toBe(true)
    expect(isProgramTokenMethod('attachment/upload')).toBe(true)
    expect(isProgramTokenMethod('unknown/method')).toBe(false)
  })
})
