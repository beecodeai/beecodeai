import { describe, expect, it } from 'vitest'
import { SERVER_METHODS } from '../../src/methods.js'
import { REPO_READ_SCOPE } from '../../src/repo-read-scope.js'

// 读权限注册表必须与 SERVER_METHODS 一一对应：遗漏 = 编译期 satisfies 失败；
// 这里额外断言「预期为读方法的集合」，防止某个读方法被静默归类成 none。
const EXPECTED_NON_NONE = new Set([
  'task/get',
  'task/getEvents',
  'task/list',
  'task/search',
  'repo/get',
  'repo/list',
  'session/list',
  'session/get',
  'session/messages',
  'session/status',
  'session/gitStatus',
  'session/contextUsage',
  'session/runtimeInfo',
  'session/interrupt',
  'session/close',
  'session/abandon',
  'attachment/get',
  'file/createAccessUrl',
  'pullRequest/view',
  'pullRequest/list',
  'pullRequest/listComputers',
  'modelPerformance/summary',
  'modelPerformance/list',
  'credential/get',
  'credential/list',
  'memory/list',
  'collection/get',
  'collection/list',
  'usage/generate',
])

describe('repo read scope registry', () => {
  it('covers exactly SERVER_METHODS', () => {
    const registryKeys = Object.keys(REPO_READ_SCOPE).sort()
    expect(registryKeys).toEqual([...SERVER_METHODS].sort())
  })

  it('classifies every expected read entry as non-none', () => {
    const actual = new Set(
      [...SERVER_METHODS].filter((method) => REPO_READ_SCOPE[method].kind !== 'none'),
    )
    expect(actual).toEqual(EXPECTED_NON_NONE)
  })

  it('keeps by-id entries with an id parameter', () => {
    expect(REPO_READ_SCOPE['task/get']).toEqual({ kind: 'task', param: 'id' })
    expect(REPO_READ_SCOPE['task/getEvents']).toEqual({ kind: 'task', param: 'taskId' })
    expect(REPO_READ_SCOPE['repo/get']).toEqual({ kind: 'repo', param: 'id' })
    expect(REPO_READ_SCOPE['session/get']).toEqual({ kind: 'session', param: 'sessionId' })
    expect(REPO_READ_SCOPE['attachment/get']).toEqual({ kind: 'attachment', param: 'id' })
    expect(REPO_READ_SCOPE['credential/get']).toEqual({ kind: 'credential', param: 'id' })
    expect(REPO_READ_SCOPE['file/createAccessUrl']).toEqual({ kind: 'file-ref', param: 'ref' })
    expect(REPO_READ_SCOPE['pullRequest/list']).toEqual({ kind: 'task' })
  })
})
