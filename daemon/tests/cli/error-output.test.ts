import { decode } from '@toon-format/toon'
import { describe, expect, it } from 'vitest'
import { CliRuntime } from '../../src/cli/runtime'

function captureError(argv: string[], error: unknown): string {
  const chunks: string[] = []
  const runtime = new CliRuntime({
    argv,
    env: {},
    stderr: { write: (value) => chunks.push(value) },
  })
  runtime.writeError(error)
  return chunks.join('')
}

describe('CLI 错误输出格式', () => {
  it('默认输出 TOON 信封（code/message/status/data）', () => {
    const text = captureError([], {
      code: 'ObjectNotFound',
      message: '对象不存在',
      status: 404,
      data: { objectType: 'task', objectId: '999999999' },
    })
    expect(text.startsWith('code: ObjectNotFound')).toBe(true)
    expect(decode(text)).toEqual({
      code: 'ObjectNotFound',
      message: '对象不存在',
      status: 404,
      data: { objectType: 'task', objectId: '999999999' },
    })
  })

  it('--json 输出 pretty JSON 信封', () => {
    const text = captureError(['--json'], {
      code: 'ObjectNotFound',
      message: '对象不存在',
      status: 404,
      data: { objectType: 'task', objectId: '999999999' },
    })
    expect(text).toContain('\n  "code": "ObjectNotFound"')
    expect(JSON.parse(text)).toEqual({
      code: 'ObjectNotFound',
      message: '对象不存在',
      status: 404,
      data: { objectType: 'task', objectId: '999999999' },
    })
  })

  it('无 code 的未知错误兜底 InternalError，不抛出', () => {
    const text = captureError([], new Error('boom'))
    expect(decode(text)).toEqual({ code: 'InternalError', message: 'boom' })
  })

  it('缺 code 的普通错误也兜底 InternalError，只有明确 code 才透传', () => {
    const text = captureError([], new Error('unexpected'))
    expect(text).toContain('code: InternalError')
  })

  it('省略 undefined 的 status/data（TOON 不写成 null）', () => {
    const text = captureError([], { code: 'InvalidParams', message: 'Task ID 必须是正整数' })
    expect(text).toBe('code: InvalidParams\nmessage: Task ID 必须是正整数\n')
    expect(text).not.toContain('status')
    expect(text).not.toContain('data')
  })

  it('message 含换行/冒号时 TOON 正确转义', () => {
    const text = captureError([], { code: 'InvalidParams', message: '第一行\n第二行: 有冒号' })
    expect(decode(text)).toEqual({ code: 'InvalidParams', message: '第一行\n第二行: 有冒号' })
  })
})
