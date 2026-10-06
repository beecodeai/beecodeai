import { describe, expect, it } from 'vitest'
import { describeRuntimeError } from '../../../src/runtime/shared/runtime-error'

describe('describeRuntimeError', () => {
  it('字符串原样返回', () => {
    expect(describeRuntimeError('Invalid API Key')).toBe('Invalid API Key')
  })

  it('只有 name（实测 Invalid API Key 场景）→ 返回 name', () => {
    expect(describeRuntimeError({ name: 'AI_APICallError' })).toBe('AI_APICallError')
  })

  it('name + message → 拼接', () => {
    expect(describeRuntimeError({ name: 'AI_APICallError', message: 'Invalid API Key' })).toBe(
      'AI_APICallError: Invalid API Key',
    )
  })

  it('message 藏在 data.message → 提取', () => {
    expect(describeRuntimeError({ name: 'E', data: { message: 'boom' } })).toBe('E: boom')
  })

  it('空对象 → 序列化兜底，不再产出无信息文案', () => {
    expect(describeRuntimeError({})).toBe('{}')
  })

  it('undefined/null → undefined（交由上层兜底）', () => {
    expect(describeRuntimeError(undefined)).toBeUndefined()
    expect(describeRuntimeError(null)).toBeUndefined()
  })
})
