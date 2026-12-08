/**
 * daemon 错误码映射：只覆盖本机执行层实际在用的码。
 * Task 流程与成员/职责等业务域的码归属 Server（见任务 44110）。
 */
import { describe, expect, it } from 'vitest'
import { ErrorCode, errorCodeToHttpStatus } from '../../src/errors'

describe('ErrorCode — daemon 执行层码', () => {
  it('保留执行层错误码', () => {
    expect(ErrorCode.InvalidParams).toBe('InvalidParams')
    expect(ErrorCode.SessionNotFound).toBe('SessionNotFound')
    expect(ErrorCode.WorkfileUnavailable).toBe('WorkfileUnavailable')
    expect(ErrorCode.RuntimeInterruptFailed).toBe('RuntimeInterruptFailed')
    expect(ErrorCode.PermissionDenied).toBe('PermissionDenied')
    expect(ErrorCode.RepoUseFailed).toBe('RepoUseFailed')
  })

  it('业务域重复码已移除（归属 Server）', () => {
    expect('TaskNotFound' in ErrorCode).toBe(false)
    expect('WorkflowInvalidTransition' in ErrorCode).toBe(false)
    expect('ConflictingAgentChange' in ErrorCode).toBe(false)
  })
})

describe('errorCodeToHttpStatus', () => {
  it('已知码按映射', () => {
    expect(errorCodeToHttpStatus('InvalidParams')).toBe(400)
    expect(errorCodeToHttpStatus('SessionNotFound')).toBe(404)
    expect(errorCodeToHttpStatus('PermissionDenied')).toBe(403)
    expect(errorCodeToHttpStatus('RuntimeInterruptFailed')).toBe(500)
    expect(errorCodeToHttpStatus('RepoUseFailed')).toBe(500)
    expect(errorCodeToHttpStatus('PullRequestNotFound')).toBe(404)
    expect(errorCodeToHttpStatus('RepoNotFound')).toBe(404)
    expect(errorCodeToHttpStatus('PullRequestViewFailed')).toBe(500)
    expect(errorCodeToHttpStatus('PullRequestListFailed')).toBe(500)
  })

  it('未知码兜底 500', () => {
    expect(errorCodeToHttpStatus('SomethingUnknown')).toBe(500)
  })
})
