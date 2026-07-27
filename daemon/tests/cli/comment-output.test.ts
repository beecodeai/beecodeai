import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatCommentCreateResult } from '../../src/cli/formatter.js'

describe('comment create CLI output', () => {
  afterEach(() => vi.restoreAllMocks())

  it('只输出评论统计和固定长度首尾预览，不输出完整正文', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const content = `首行 ${'a'.repeat(100)}\n中间正文\n尾行 ${'z'.repeat(100)}`

    formatCommentCreateResult({
      id: 12,
      task_id: 'task-1',
      author_id: 'agent-1',
      created_at: 0,
      content,
    })

    const output = log.mock.calls.flat().join('\n')
    expect(output).toContain(
      `${content.length} 字符 / 3 行 / ${Buffer.byteLength(content, 'utf8')} 字节`,
    )
    expect(output).toContain('开头')
    expect(output).toContain('结尾')
    expect(output).not.toContain('中间正文')
    expect(output).not.toContain('a'.repeat(100))
    expect(output).not.toContain('z'.repeat(100))
  })

  it('带 stage 信息时输出阶段变化', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    formatCommentCreateResult({
      id: 12,
      task_id: 'task-1',
      author_id: 'agent-1',
      created_at: 0,
      content: 'hello',
      old_stage: 'discussing',
      new_stage: 'developing',
    })

    expect(log.mock.calls.flat().join('\n')).toContain('discussing')
    expect(log.mock.calls.flat().join('\n')).toContain('developing')
  })

  it('内容以换行结尾时仍输出固定长度结尾', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    const content = `${'a'.repeat(80)}\n`
    formatCommentCreateResult({ content })

    const output = log.mock.calls.flat().join('\n')
    expect(output).toContain(`内容  ${content.replaceAll('\n', '\\n')}`)
  })

  it('短内容只显示一次，避免开头和结尾重叠', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    formatCommentCreateResult({ content: 'short content' })

    const output = log.mock.calls.flat().join('\n')
    expect(output).toContain('内容  short content')
    expect(output).not.toContain('开头')
    expect(output).not.toContain('结尾')
  })

  it('末行提示：评论不代表 turn 结束、不要停下来等回复、可做则继续执行', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    formatCommentCreateResult({ content: 'hello' })

    const calls = log.mock.calls.flat()
    const lastLine = String(calls[calls.length - 1])
    expect(lastLine).toContain('评论已发出')
    expect(lastLine).toContain('不代表turn结束')
    expect(lastLine).toContain('不要停下来等回复')
    expect(lastLine).toContain('立即继续执行')
  })
})
