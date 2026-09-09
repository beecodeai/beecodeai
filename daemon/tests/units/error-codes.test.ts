/**
 * 错误码测试 — 新增的 task-driven 错误码映射验证
 */
import { describe, expect, it } from 'vitest'
import { ErrorCode } from '../../src/errors'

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
