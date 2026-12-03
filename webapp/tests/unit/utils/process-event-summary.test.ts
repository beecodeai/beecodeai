import { describe, expect, it } from 'vitest'
import { compactSummary, stripTagPrefix } from '@/utils/process-event-summary'

describe('compactSummary', () => {
  it('keeps the heading as a lead-in and folds paragraphs into one line', () => {
    expect(compactSummary('## 复核结论\n\n两行可以，作者名要小一点。\n\n再补一条。')).toBe(
      '复核结论：两行可以，作者名要小一点。 再补一条。',
    )
  })

  it('folds fenced code blocks into a marker instead of pasting the code', () => {
    expect(compactSummary('改这里：\n\n```ts\nconst a = 1\n```\n\n然后复测。')).toBe(
      '改这里：〔代码〕 然后复测。',
    )
  })

  it('keeps image alt text and table cell text', () => {
    expect(compactSummary('![标注图](mention://attachment/1.png)')).toBe('[图片：标注图]')
    // 表格行之间用「；」分开，避免多行粘成一句
    expect(compactSummary('| 视口 | 高度 |\n|---|---|\n| 390 | 528 |')).toBe(
      '视口 · 高度；390 · 528',
    )
  })

  it('renders mentions and links as their visible text', () => {
    expect(compactSummary('[@boss](mention://user/1) 请看 [提案](mention://attachment/2.md)')).toBe(
      '@boss 请看 提案',
    )
  })

  it('keeps word-internal underscores and paired inline markers only', () => {
    expect(compactSummary('改 task_briefing 里的字段')).toBe('改 task_briefing 里的字段')
    // Python dunder 不是粗体标记
    expect(compactSummary('Task__init__ 里的字段')).toBe('Task__init__ 里的字段')
    // 真正的粗体仍然去掉标记
    expect(compactSummary('改 __加粗__ 文本')).toBe('改 加粗 文本')
    expect(compactSummary('路径 ~/foo/bar 不要动')).toBe('路径 ~/foo/bar 不要动')
    expect(compactSummary('a * b 是乘法')).toBe('a * b 是乘法')
    expect(compactSummary('改 **加粗** 和 *斜体* 和 `代码`')).toBe('改 加粗 和 斜体 和 代码')
  })

  it('never returns an empty string for image-only or code-only content', () => {
    expect(compactSummary('![](mention://attachment/1.png)')).toBe('[图片]')
    expect(compactSummary('```\ncode\n```')).toBe('〔代码〕')
  })
})

describe('stripTagPrefix', () => {
  it('drops the tag word and following punctuation when it is identical', () => {
    expect(stripTagPrefix('审查通过。5 条都闭合', '审查通过')).toBe('5 条都闭合')
    expect(stripTagPrefix('批准实施：先做服务端判定', '批准实施')).toBe('先做服务端判定')
  })

  it('keeps text that only looks like the tag (同义但不同字)', () => {
    // 「变更已合并」≠「变更合并」：不同字面不去，否则整句只剩编号。
    expect(stripTagPrefix('变更已合并：[#364](https://example.test/364)', '变更合并')).toBe(
      '变更已合并：[#364](https://example.test/364)',
    )
    // 「退回了提案」≠「审查不通过」：不同字面不去。
    expect(stripTagPrefix('退回了提案：折叠态的文字颜色还是浅灰', '审查不通过')).toBe(
      '退回了提案：折叠态的文字颜色还是浅灰',
    )
    expect(stripTagPrefix('不通过。先统一状态', '审查不通过')).toBe('不通过。先统一状态')
  })

  it('keeps the child task title after the tag word', () => {
    expect(stripTagPrefix('子任务「登录页重做」提交了提案', '子任务')).toBe(
      '「登录页重做」提交了提案',
    )
  })

  it('keeps the original text when the body is only the tag word', () => {
    expect(stripTagPrefix('审查通过。', '审查通过')).toBe('审查通过。')
  })

  it('leaves the text untouched when it does not start with the tag', () => {
    expect(stripTagPrefix('提示：先检查上一任务实例', '任务触发')).toBe('提示：先检查上一任务实例')
    expect(stripTagPrefix('随便一段话', undefined)).toBe('随便一段话')
  })
})
