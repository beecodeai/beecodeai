/**
 * SDK 错误判定函数单元测试 — wire protocol v4.2
 *
 * 测试意图：验证 errors.ts 中所有 isXxx 谓词函数对
 * 1) 匹配 SdkError（命中）
 * 2) 不匹配 SdkError（不命中）
 * 3) 非 SdkError 输入（普通 Error / null / undefined / 字符串 / 对象）
 * 都返回正确的布尔值。
 *
 * v4.2 差异：删除 BufferTruncated 错误码与 isBufferTruncated 判定函数
 * （gap 不再是错误，改由 subscribe-response.firstAvailableSeq 暴露事实）。
 */

import { describe, expect, it } from 'vitest'
import {
  ErrorCode,
  isConflictError,
  isInvalidParams,
  isNetworkError,
  isNotFoundError,
  isSdkError,
  isSessionDead,
  isTimeoutError,
  isTurnInProgress,
  SdkError,
} from '@/lib/sdk/errors.js'

// 非 SdkError 的输入样本，每个判定函数都应对它们一律返回 false
const NON_SDK_INPUTS: ReadonlyArray<readonly [string, unknown]> = [
  ['plain Error', new Error('boom')],
  ['TypeError', new TypeError('wrong type')],
  ['null', null],
  ['undefined', undefined],
  ['string', 'NetworkError'],
  ['plain object', { code: 'NetworkError', status: 0 }],
  ['number', 404],
]

describe('SdkError', () => {
  it('携带 message / status / code / data 字段', () => {
    const err = new SdkError('msg', 500, 'InternalError', { foo: 1 })
    expect(err.message).toBe('msg')
    expect(err.status).toBe(500)
    expect(err.code).toBe('InternalError')
    expect(err.data).toEqual({ foo: 1 })
    expect(err.name).toBe('SdkError')
    expect(err).toBeInstanceOf(Error)
  })

  it('data 可省略', () => {
    const err = new SdkError('x', 0, 'NetworkError')
    expect(err.data).toBeUndefined()
  })
})

describe('isSdkError', () => {
  it('SdkError 实例返回 true', () => {
    expect(isSdkError(new SdkError('m', 500, 'InternalError'))).toBe(true)
  })

  it.each(NON_SDK_INPUTS)('非 SdkError 输入 (%s) 返回 false', (_label, input) => {
    expect(isSdkError(input)).toBe(false)
  })
})

describe('isNetworkError', () => {
  it('status === 0 命中', () => {
    expect(isNetworkError(new SdkError('m', 0, 'SomethingElse'))).toBe(true)
  })

  it('code === NetworkError 命中（即便 status 非 0）', () => {
    expect(isNetworkError(new SdkError('m', 503, ErrorCode.NetworkError))).toBe(true)
  })

  it('status !== 0 且 code 非 NetworkError 不命中', () => {
    expect(isNetworkError(new SdkError('m', 500, ErrorCode.InternalError))).toBe(false)
  })

  it.each(NON_SDK_INPUTS)('非 SdkError 输入 (%s) 返回 false', (_label, input) => {
    expect(isNetworkError(input)).toBe(false)
  })
})

describe('isNotFoundError', () => {
  it('status === 404 命中', () => {
    expect(isNotFoundError(new SdkError('m', 404, ErrorCode.SessionNotFound))).toBe(true)
  })

  it('status !== 404 不命中', () => {
    expect(isNotFoundError(new SdkError('m', 400, ErrorCode.SessionNotFound))).toBe(false)
    expect(isNotFoundError(new SdkError('m', 405, ErrorCode.MethodNotAllowed))).toBe(false)
  })

  it.each(NON_SDK_INPUTS)('非 SdkError 输入 (%s) 返回 false', (_label, input) => {
    expect(isNotFoundError(input)).toBe(false)
  })
})

describe('isConflictError', () => {
  it('status === 409 命中', () => {
    expect(isConflictError(new SdkError('m', 409, ErrorCode.AgentExists))).toBe(true)
  })

  it('status !== 409 不命中', () => {
    expect(isConflictError(new SdkError('m', 404, ErrorCode.AgentExists))).toBe(false)
    expect(isConflictError(new SdkError('m', 400, 'InvalidRequest'))).toBe(false)
  })

  it.each(NON_SDK_INPUTS)('非 SdkError 输入 (%s) 返回 false', (_label, input) => {
    expect(isConflictError(input)).toBe(false)
  })
})

describe('isTimeoutError', () => {
  it('code === Timeout 命中', () => {
    expect(isTimeoutError(new SdkError('m', 500, ErrorCode.Timeout))).toBe(true)
  })

  it('status === 408 命中', () => {
    expect(isTimeoutError(new SdkError('m', 408, 'SomethingElse'))).toBe(true)
  })

  it('status === 504 命中', () => {
    expect(isTimeoutError(new SdkError('m', 504, 'SomethingElse'))).toBe(true)
  })

  it('既不是 Timeout code 也不是 408/504 不命中', () => {
    expect(isTimeoutError(new SdkError('m', 500, ErrorCode.InternalError))).toBe(false)
    expect(isTimeoutError(new SdkError('m', 502, 'BadGateway'))).toBe(false)
  })

  it.each(NON_SDK_INPUTS)('非 SdkError 输入 (%s) 返回 false', (_label, input) => {
    expect(isTimeoutError(input)).toBe(false)
  })
})

describe('isInvalidParams', () => {
  it('code === InvalidParams 命中', () => {
    expect(isInvalidParams(new SdkError('m', 400, ErrorCode.InvalidParams))).toBe(true)
  })

  it('code 非 InvalidParams 不命中', () => {
    expect(isInvalidParams(new SdkError('m', 400, ErrorCode.InvalidRequest))).toBe(false)
  })

  it.each(NON_SDK_INPUTS)('非 SdkError 输入 (%s) 返回 false', (_label, input) => {
    expect(isInvalidParams(input)).toBe(false)
  })
})

describe('isTurnInProgress (v4.1 新增)', () => {
  it('code === TurnInProgress 命中', () => {
    expect(isTurnInProgress(new SdkError('m', 409, ErrorCode.TurnInProgress))).toBe(true)
  })

  it('code 不一致不命中', () => {
    expect(isTurnInProgress(new SdkError('m', 409, ErrorCode.AgentExists))).toBe(false)
  })

  it.each(NON_SDK_INPUTS)('非 SdkError 输入 (%s) 返回 false', (_label, input) => {
    expect(isTurnInProgress(input)).toBe(false)
  })
})

describe('isSessionDead (v4.1 新增)', () => {
  it('code === SessionDead 命中', () => {
    expect(isSessionDead(new SdkError('m', 410, ErrorCode.SessionDead))).toBe(true)
  })

  it('code 不一致不命中', () => {
    expect(isSessionDead(new SdkError('m', 410, ErrorCode.SessionNotFound))).toBe(false)
  })

  it.each(NON_SDK_INPUTS)('非 SdkError 输入 (%s) 返回 false', (_label, input) => {
    expect(isSessionDead(input)).toBe(false)
  })
})

describe('ErrorCode 常量值', () => {
  it('保留的错误码字符串值正确（HTTP RPC 路径仍用）', () => {
    expect(ErrorCode.TurnInProgress).toBe('TurnInProgress')
    expect(ErrorCode.SessionDead).toBe('SessionDead')
    expect(ErrorCode.TaskClosed).toBe('TaskClosed')
    expect(ErrorCode.MentionQueryNotSupported).toBe('MentionQueryNotSupported')
  })

  it('v4.2 已删除 BufferTruncated 错误码', () => {
    expect((ErrorCode as Record<string, unknown>).BufferTruncated).toBeUndefined()
  })
})
