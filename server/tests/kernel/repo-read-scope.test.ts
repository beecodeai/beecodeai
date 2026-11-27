import { describe, expect, it } from 'vitest'
import { SERVER_METHODS } from '../../src/methods.js'
import { REPO_READ_SCOPE } from '../../src/repo-read-scope.js'

// 读权限注册表与 SERVER_METHODS 一一对应：遗漏 = 编译期 satisfies 失败。
// 这里再断言本轮（v6.1，仅 task/repo 两类）预期的非 none 集合，防止读方法被静默归类成 none。
const EXPECTED_NON_NONE = new Set([
  'daemon/credential/materialize',
  'daemon/executionContext/get',
  'daemon/provider/materialize',
  'daemon/session/binding/get',
  'daemon/session/contextReset',
  'daemon/session/taskEventsCatchUp',
  'pullRequest/create',
  'session/abandon',
  'session/close',
  'session/contextUsage',
  'session/get',
  'session/gitStatus',
  'session/interrupt',
  'session/list',
  'session/messages',
  'session/runtimeInfo',
  'session/status',
  'task/get',
  'task/getLatestRecurringInstance',
  'task/getCredentials',
  'task/getEvents',
  'task/authorizeCredential',
  'task/revokeCredential',
  'task/list',
  'task/search',
  'task/setOwner',
  'workfile/create',
  'repo/get',
  'repo/list',
  'repo/provision',
  'repo/pushMirrorAdd',
  'repo/pushMirrorDelete',
  'repo/pushMirrorGet',
  'repo/pushMirrorSync',
  'repo/setArchived',
  'repo/setPinned',
])

describe('repo read scope registry', () => {
  it('covers exactly SERVER_METHODS', () => {
    expect(Object.keys(REPO_READ_SCOPE).sort()).toEqual([...SERVER_METHODS].sort())
  })

  it('classifies exactly the task/repo/session entries as non-none', () => {
    const actual = new Set(
      [...SERVER_METHODS].filter((method) => REPO_READ_SCOPE[method].kind !== 'none'),
    )
    expect(actual).toEqual(EXPECTED_NON_NONE)
  })

  it('marks the 6 daemon data methods as session scope with allowSystemTest', () => {
    for (const method of [
      'daemon/credential/materialize',
      'daemon/executionContext/get',
      'daemon/provider/materialize',
      'daemon/session/binding/get',
      'daemon/session/contextReset',
      'daemon/session/taskEventsCatchUp',
    ])
      expect(REPO_READ_SCOPE[method]).toEqual({
        kind: 'session',
        param: 'sessionId',
        allowSystemTest: true,
      })
  })

  it('keeps control-channel daemon methods as none', () => {
    for (const method of [
      'daemon/computer/enroll',
      'daemon/computer/heartbeat',
      'daemon/desktop/sync',
      'daemon/task/briefingDue',
      'daemon/task/cleanupCandidates',
    ])
      expect(REPO_READ_SCOPE[method]).toEqual({ kind: 'none' })
  })

  it('keeps by-id entries with an id parameter', () => {
    expect(REPO_READ_SCOPE['task/get']).toEqual({ kind: 'task', param: 'id' })
    expect(REPO_READ_SCOPE['task/getEvents']).toEqual({ kind: 'task', param: 'taskId' })
    expect(REPO_READ_SCOPE['repo/get']).toEqual({ kind: 'repo', param: 'id' })
    expect(REPO_READ_SCOPE['pullRequest/create']).toEqual({ kind: 'repo', param: 'repoId' })
    expect(REPO_READ_SCOPE['repo/setPinned']).toEqual({ kind: 'repo', param: 'id' })
    expect(REPO_READ_SCOPE['task/list']).toEqual({ kind: 'query-filtered' })
    expect(REPO_READ_SCOPE['repo/list']).toEqual({ kind: 'query-filtered' })
    expect(REPO_READ_SCOPE['task/search']).toEqual({ kind: 'query-filtered' })
    expect(REPO_READ_SCOPE['session/get']).toEqual({ kind: 'session', param: 'sessionId' })
    expect(REPO_READ_SCOPE['session/interrupt']).toEqual({ kind: 'session', param: 'sessionId' })
    expect(REPO_READ_SCOPE['session/list']).toEqual({ kind: 'query-filtered' })
  })
})
