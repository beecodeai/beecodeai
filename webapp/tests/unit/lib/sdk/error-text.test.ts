import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { errorSummary, errorText, SdkError } from '@/lib/sdk'

/**
 * errorText 是 AUTH-05 用户可见错误文案的唯一定位机制（提案 §3.1）：
 * - 正文 = text ?? message；text 只用于「界面按 code 分支」时本业务显式给的文案，不是兜底。
 * - 有 code 时附「（错误码：CODE）」；本地错误无 code 时不带括号。
 * - 原始错误无条件进 console.error（含 null / undefined），供诊断。
 */
describe('errorText', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    errorSpy.mockRestore()
  })

  it('有 code + message：message 后附错误码', () => {
    expect(errorText(new SdkError('密码错误', 0, 'PasswordIncorrect'))).toBe(
      '密码错误（错误码：PasswordIncorrect）',
    )
  })

  it('有 code + 无 message：只展示错误码', () => {
    expect(errorText(new SdkError('', 0, 'PasswordIncorrect'))).toBe('错误码：PasswordIncorrect')
  })

  it('无 code 的普通 Error：只展示 message，不带括号', () => {
    expect(errorText(new Error('文件读取失败'))).toBe('文件读取失败')
  })

  it('业务文案 text 覆盖源头 message（无 code 时不附括号）', () => {
    expect(errorText(new Error('raw english'), '当前密码错误')).toBe('当前密码错误')
  })

  it('业务文案 + code：本地文案后仍携带错误码', () => {
    expect(
      errorText(new SdkError('raw english', 0, 'CurrentPasswordIncorrect'), '当前密码错误'),
    ).toBe('当前密码错误（错误码：CurrentPasswordIncorrect）')
  })

  it('{ code, message } 对象：提取两者', () => {
    expect(errorText({ code: 'ObjectNotFound', message: '任务不存在' })).toBe(
      '任务不存在（错误码：ObjectNotFound）',
    )
  })

  it('只有 code 的对象：只展示错误码', () => {
    expect(errorText({ code: 'TaskClosed' })).toBe('错误码：TaskClosed')
  })

  it('只有 message 的对象：只展示 message', () => {
    expect(errorText({ message: '只有消息' })).toBe('只有消息')
  })

  it('字符串错误直接作为 message', () => {
    expect(errorText('网络连接失败')).toBe('网络连接失败')
  })

  it('空字符串 / 空对象 / null / undefined：正文为空且不附括号', () => {
    expect(errorText('')).toBe('')
    expect(errorText({})).toBe('')
    expect(errorText(null)).toBe('')
    expect(errorText(undefined)).toBe('')
  })

  it('原始 error 被 console 收到（SdkError 实例原样传入）', () => {
    const original = new SdkError('原文', 0, 'SomeCode')
    errorText(original)
    expect(errorSpy).toHaveBeenCalledWith(original, '[errorText]', 'SomeCode')
  })

  it('无 code 时 console 的 code 槽位是空串', () => {
    const original = new Error('boom')
    errorText(original)
    expect(errorSpy).toHaveBeenCalledWith(original, '[errorText]', '')
  })

  it('null / undefined 边界也进入 console', () => {
    errorText(null)
    expect(errorSpy).toHaveBeenCalledWith(null, '[errorText]', '')
    errorText(undefined)
    expect(errorSpy).toHaveBeenCalledWith(undefined, '[errorText]', '')
  })
})
describe('errorSummary', () => {
  it('只取可读正文，不附错误码', () => {
    expect(errorSummary(new SdkError('服务令牌无效', 401, 'gitea_service_token_invalid'))).toBe(
      '服务令牌无效',
    )
  })

  it('普通 Error 与 { message } 对象都能取到正文', () => {
    expect(errorSummary(new Error('网络错误'))).toBe('网络错误')
    expect(errorSummary({ message: '只有消息' })).toBe('只有消息')
  })

  it('没有可读正文时用兜底文案', () => {
    expect(errorSummary({ code: 'Timeout' }, '请求超时')).toBe('请求超时')
    expect(errorSummary(null, '请求超时')).toBe('请求超时')
  })
})
