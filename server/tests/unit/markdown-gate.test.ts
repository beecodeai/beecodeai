import { beforeEach, describe, expect, it, vi } from 'vitest'

const { parseMermaidMock } = vi.hoisted(() => ({ parseMermaidMock: vi.fn() }))

vi.mock('../../src/markdown-mermaid.js', () => ({
  parseMermaid: parseMermaidMock,
}))

import { MarkdownCheckerUnavailable } from '../../src/markdown-errors.js'
import { assertMarkdownOrThrow } from '../../src/markdown-gate.js'

const BT = String.fromCharCode(96)
const mermaidFence = BT.repeat(3) + 'mermaid\nflowchart TD\n A-->B\n' + BT.repeat(3)

beforeEach(() => {
  parseMermaidMock.mockReset()
})

describe('markdown-gate 错误映射', () => {
  it('内容问题抛 InvalidParams 并带行号', async () => {
    await expect(
      assertMarkdownOrThrow(
        '第一段\n\n' + BT.repeat(3) + 'ts\ncode\n\n第二段',
        '评论正文',
        'rid-1',
      ),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
    expect(parseMermaidMock).not.toHaveBeenCalled()
  })

  it('没有 Mermaid 图块时不加载校验器', async () => {
    await assertMarkdownOrThrow('# 标题\n\n正文', '评论正文', 'rid-3')
    expect(parseMermaidMock).not.toHaveBeenCalled()
  })

  it('有 Mermaid 图块时交给校验器', async () => {
    parseMermaidMock.mockResolvedValue({ ok: true })
    await assertMarkdownOrThrow(mermaidFence, '评论正文', 'rid-4')
    expect(parseMermaidMock).toHaveBeenCalledTimes(1)
  })

  it('Worker 原始堆栈进入日志，响应仍是通用 InternalError', async () => {
    const failure = new MarkdownCheckerUnavailable('boom')
    failure.workerStack = 'Error: boom\n    at parse (worker.js:10:3)'
    parseMermaidMock.mockRejectedValue(failure)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await expect(assertMarkdownOrThrow(mermaidFence, '评论正文', 'rid-9')).rejects.toMatchObject({
        code: 'InternalError',
        message: '服务器内部错误，请稍后重试',
      })
      const logged = spy.mock.calls.map((call) => call.map(String).join(' ')).join('\n')
      expect(logged).toContain('rid-9')
      expect(logged).toContain('at parse (worker.js:10:3)')
    } finally {
      spy.mockRestore()
    }
  })

  it('校验器故障抛 InternalError，原始原因只进日志（带请求 ID）', async () => {
    parseMermaidMock.mockRejectedValue(new MarkdownCheckerUnavailable('boom'))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await expect(assertMarkdownOrThrow(mermaidFence, '评论正文', 'rid-2')).rejects.toMatchObject({
        code: 'InternalError',
        message: '服务器内部错误，请稍后重试',
      })
      const logged = spy.mock.calls.map((call) => String(call[0])).join('\n')
      expect(logged).toContain('rid-2')
      expect(logged).toContain('checker failed')
    } finally {
      spy.mockRestore()
    }
  })
})
