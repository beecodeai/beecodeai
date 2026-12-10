import { describe, expect, it } from 'vitest'
import {
  createPastedTextAttachment,
  LONG_TEXT_PASTE_THRESHOLD,
  shouldConvertPastedText,
} from '@/components/tasks/long-text-paste.js'
import { splitTaskInput } from '@/lib/markdown-plain-text'

const FIXED_NOW = new Date(2026, 11, 10, 19, 56, 37)

describe('long-text-paste — 阈值', () => {
  it('399 字不转，400/401 字转', () => {
    expect(shouldConvertPastedText('x'.repeat(LONG_TEXT_PASTE_THRESHOLD - 1))).toBe(false)
    expect(shouldConvertPastedText('x'.repeat(LONG_TEXT_PASTE_THRESHOLD))).toBe(true)
    expect(shouldConvertPastedText('x'.repeat(LONG_TEXT_PASTE_THRESHOLD + 1))).toBe(true)
  })

  it('按 trim 后长度判断，纯空白不转', () => {
    expect(shouldConvertPastedText(' '.repeat(LONG_TEXT_PASTE_THRESHOLD + 10))).toBe(false)
    expect(shouldConvertPastedText('x'.repeat(LONG_TEXT_PASTE_THRESHOLD) + ' '.repeat(10))).toBe(
      true,
    )
  })
})

describe('long-text-paste — 标题与文件名', () => {
  it('Markdown 标题作为链接文字，文件名带 .md，内容原样保存', async () => {
    const text = '# 需求说明\n\n正文'.repeat(100)
    const { file, displayName } = createPastedTextAttachment(text, FIXED_NOW)
    expect(displayName).toBe('需求说明')
    expect(file.name).toBe('需求说明.md')
    expect(file.type).toBe('text/markdown')
    expect(await file.text()).toBe(text)
  })

  it('第一行作为标题；链接文字不带 .md', () => {
    const text = '第一行标题\n\n' + '正文'.repeat(300)
    const { file, displayName } = createPastedTextAttachment(text, FIXED_NOW)
    expect(displayName).toBe('第一行标题')
    expect(displayName.endsWith('.md')).toBe(false)
    expect(file.name).toBe('第一行标题.md')
  })

  it('标题为空时回退时间戳', () => {
    const { file, displayName } = createPastedTextAttachment('\n\n', FIXED_NOW)
    expect(displayName).toBe('粘贴内容-20261210-195637')
    expect(file.name).toBe('粘贴内容-20261210-195637.md')
  })

  it('文件名清洗非法字符，链接文字保留标题', () => {
    const text = 'a/b:c*d"e|h\n\n' + '正文'.repeat(300)
    const { file, displayName } = createPastedTextAttachment(text, FIXED_NOW)
    expect(displayName).toBe('a/b:c*d"e|h')
    expect(file.name).toBe('a-b-c-d-e-h.md')
  })

  it('标题过长时链接文字 80 字、文件名 60 字', () => {
    const text = '标'.repeat(120) + '\n\n' + '正文'.repeat(300)
    const { file, displayName } = createPastedTextAttachment(text, FIXED_NOW)
    expect(Array.from(displayName)).toHaveLength(80)
    expect(displayName.endsWith('…')).toBe(true)
    expect(Array.from(file.name)).toHaveLength(63)
    expect(file.name.endsWith('.md')).toBe(true)
  })

  it('只粘贴链接时，任务标题取链接文字', () => {
    expect(splitTaskInput('[需求说明](mention://attachment/1.md)').title).toBe('需求说明')
  })

  it('先写一行再粘贴时，任务标题仍是第一行', () => {
    expect(splitTaskInput('第一行标题\n\n[需求说明](mention://attachment/1.md)').title).toBe(
      '第一行标题',
    )
  })
})
