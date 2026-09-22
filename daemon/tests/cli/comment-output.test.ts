import { describe, expect, it } from 'vitest'
import { formatCommentCreateResult } from '../../src/cli/formatter.js'

describe('comment create CLI output', () => {
  it('只输出评论统计和固定长度首尾预览，不输出完整正文', () => {
    const lines: string[] = []
    const content = `首行 ${'a'.repeat(100)}\n中间正文\n尾行 ${'z'.repeat(100)}`

    formatCommentCreateResult(
      {
        id: 12,
        taskId: 1017,
        authorId: 282554,
        createdAt: 0,
        content,
      },
      (value) => lines.push(value),
    )

    const output = lines.join('\n')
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
    const lines: string[] = []

    formatCommentCreateResult(
      {
        id: 12,
        taskId: 1017,
        authorId: 282554,
        createdAt: 0,
        content: 'hello',
        oldStage: 'discussing',
        newStage: 'developing',
      },
      (value) => lines.push(value),
    )

    expect(lines.join('\n')).toContain('discussing')
    expect(lines.join('\n')).toContain('developing')
  })

  it('内容以换行结尾时仍输出固定长度结尾', () => {
    const lines: string[] = []

    const content = `${'a'.repeat(80)}\n`
    formatCommentCreateResult({ content }, (value) => lines.push(value))

    const output = lines.join('\n')
    expect(output).toContain(`内容  ${content.replaceAll('\n', '\\n')}`)
  })

  it('短内容只显示一次，避免开头和结尾重叠', () => {
    const lines: string[] = []

    formatCommentCreateResult({ content: 'short content' }, (value) => lines.push(value))

    const output = lines.join('\n')
    expect(output).toContain('内容  short content')
    expect(output).not.toContain('开头')
    expect(output).not.toContain('结尾')
  })

  it('末行提示：评论不代表 turn 结束、不要停下来等回复、可做则继续执行', () => {
    const lines: string[] = []

    formatCommentCreateResult({ content: 'hello' }, (value) => lines.push(value))

    const lastLine = String(lines.at(-1))
    expect(lastLine).toContain('评论已发出')
    expect(lastLine).toContain('不代表turn结束')
    expect(lastLine).toContain('不要停下来等回复')
    expect(lastLine).toContain('立即继续执行')
  })

  it('展示随评论生效的成员变更', () => {
    const lines: string[] = []

    formatCommentCreateResult(
      {
        content: '',
        agentChanges: [
          { action: 'assign_role', role: 'executor', toAgentId: 2 },
          { action: 'pause_agent', agentId: 3 },
          { action: 'remove_agent', agentId: 4 },
        ],
      },
      (value) => lines.push(value),
    )

    expect(lines.join('\n')).toContain('成员变更  executor → 2；停用 3；移除 4')
  })
})
