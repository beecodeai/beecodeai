/**
 * 错误码测试 — 新增的 task-driven 错误码映射验证
 */
import { describe, expect, it } from 'vitest'
import { ErrorCode, errorCodeToHttpStatus } from '../../src/errors'

describe('ErrorCode — task-driven additions', () => {
  it('RepoNotFound exists', () => {
    expect(ErrorCode.RepoNotFound).toBe('RepoNotFound')
  })

  it('RepoExists exists', () => {
    expect(ErrorCode.RepoExists).toBe('RepoExists')
  })

  it('TaskNotFound exists', () => {
    expect(ErrorCode.TaskNotFound).toBe('TaskNotFound')
  })

  it('TaskExists exists', () => {
    expect(ErrorCode.TaskExists).toBe('TaskExists')
  })

  it('CommentNotFound exists', () => {
    expect(ErrorCode.CommentNotFound).toBe('CommentNotFound')
  })
})

describe('errorCodeToHttpStatus — task-driven mappings', () => {
  it('RepoNotFound → 404', () => {
    expect(errorCodeToHttpStatus('RepoNotFound')).toBe(404)
  })

  it('TaskNotFound → 404', () => {
    expect(errorCodeToHttpStatus('TaskNotFound')).toBe(404)
  })

  it('CommentNotFound → 404', () => {
    expect(errorCodeToHttpStatus('CommentNotFound')).toBe(404)
  })

  it('RepoExists → 409', () => {
    expect(errorCodeToHttpStatus('RepoExists')).toBe(409)
  })

  it('TaskExists → 409', () => {
    expect(errorCodeToHttpStatus('TaskExists')).toBe(409)
  })

  it('RuntimeInterruptFailed → 500', () => {
    expect(errorCodeToHttpStatus('RuntimeInterruptFailed')).toBe(500)
  })
})
