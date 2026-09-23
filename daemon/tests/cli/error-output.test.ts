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
  it('--json 错误对象是 pretty JSON，不是 compact 单行', () => {
    const text = captureError(['--json'], {
      code: 'ObjectNotFound',
      message: 'task not found',
      status: 404,
      data: { objectType: 'task', objectId: '999999999' },
    })

    expect(text).toContain('\n  "code": "ObjectNotFound"')
    expect(text).toContain('\n  "status": 404')
    expect(JSON.parse(text)).toEqual({
      code: 'ObjectNotFound',
      message: 'task not found',
      status: 404,
      data: { objectType: 'task', objectId: '999999999' },
    })
  })

  it('非 --json 错误保持单行中文文案', () => {
    const text = captureError([], new Error('boom'))
    expect(text).toBe('错误: boom\n')
  })
})
