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

  it('非 --json 结构化错误在同一行追加 code 与 data', () => {
    const error = Object.assign(new Error('Attachment is not ready'), {
      code: 'AttachmentNotReady',
      status: 409,
      data: { attachmentRef: '20260925/01a0daa9-74cd-75ad-adcf-1814118e1f31.png' },
    })
    const text = captureError([], error)
    expect(text).toBe(
      '错误: Attachment is not ready code=AttachmentNotReady data={"attachmentRef":"20260925/01a0daa9-74cd-75ad-adcf-1814118e1f31.png"}\n',
    )
  })

  it('非 --json 只有 code 时只追加 code', () => {
    const error = Object.assign(new Error('task not found'), {
      code: 'ObjectNotFound',
      status: 404,
    })
    const text = captureError([], error)
    expect(text).toBe('错误: task not found code=ObjectNotFound\n')
  })
})
