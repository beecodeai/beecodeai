/**
 * comment-height-estimate 单元测试
 *
 * 验证高度预估函数的逻辑正确性，覆盖各类 Markdown 内容形态和边界情况。
 */
import { describe, expect, it } from 'vitest'
import {
  estimateCommentHeight,
  estimateEventHeights,
} from '../../src/utils/comment-height-estimate'

describe('estimateCommentHeight', () => {
  it('空内容返回基础 chrome 高度', () => {
    const h = estimateCommentHeight('')
    // 至少 1 行：FIXED_CHROME(48) + 1*LINE_HEIGHT(24) = 72
    expect(h).toBeGreaterThanOrEqual(48)
    expect(h).toBeLessThanOrEqual(100)
  })

  it('纯文本按长度估算行数', () => {
    const short = estimateCommentHeight('OK')
    const long = estimateCommentHeight('这是一段比较长的评论内容，包含很多中文字符。'.repeat(5))
    expect(long).toBeGreaterThan(short)
    // 长文本至少是短文本的 2 倍
    expect(long).toBeGreaterThan(short * 2)
  })

  it('prose 多段落间距计入高度预估', () => {
    const singleParagraph = estimateCommentHeight('第一段 第二段')
    const twoParagraphs = estimateCommentHeight('第一段\n\n第二段')
    expect(twoParagraphs).toBeGreaterThan(singleParagraph + 10)
  })

  it('prose 标题层级间距计入高度预估', () => {
    const plainText = estimateCommentHeight('一级标题')
    const heading = estimateCommentHeight('# 一级标题')
    expect(heading).toBeGreaterThan(plainText + 10)
  })

  it('包含代码块增加额外高度', () => {
    const noBlock = estimateCommentHeight('普通文本')
    const withBlock = estimateCommentHeight('文本 ```\ncode here\n``` 更多文本')
    // 代码块额外高度 60px
    expect(withBlock).toBeGreaterThan(noBlock + 40)
  })

  it('多个代码块叠加高度', () => {
    const oneBlock = estimateCommentHeight('```\ncode1\n```')
    const twoBlocks = estimateCommentHeight('```\ncode1\n``` 中间 ```\ncode2\n```')
    expect(twoBlocks).toBeGreaterThan(oneBlock + 40)
  })

  it('不成对的 backtick 不计为代码块', () => {
    const paired = estimateCommentHeight('```\ncode\n```')
    const unpaired = estimateCommentHeight('``` 只有开头没有结尾')
    // 不成对不计数，高度应相近（字符数近似时）
    expect(unpaired).toBeLessThan(paired)
  })

  it('包含图片增加额外高度', () => {
    const noImage = estimateCommentHeight('文本')
    const withImage = estimateCommentHeight('文本 ![描述](http://a.png) 更多')
    // 图片额外高度 208px
    expect(withImage).toBeGreaterThan(noImage + 150)
  })

  it('包含表格行增加额外高度', () => {
    const noTable = estimateCommentHeight('文本')
    const withTable = estimateCommentHeight('| A | B |\n| 1 | 2 |')
    // 表格额外高度 per row
    expect(withTable).toBeGreaterThan(noTable + 50)
  })

  it('纯数字/标点不影响逻辑', () => {
    const h = estimateCommentHeight('12345 !@#$%')
    // 不会崩溃，返回合理值
    expect(h).toBeGreaterThan(0)
  })

  it('null/undefined 不崩溃', () => {
    // @ts-expect-error 测试边界
    expect(() => estimateCommentHeight(null)).not.toThrow()
    // @ts-expect-error 测试边界
    expect(() => estimateCommentHeight(undefined)).not.toThrow()
  })
})

describe('estimateEventHeights', () => {
  it('空数组返回空数组', () => {
    expect(estimateEventHeights([])).toEqual([])
  })

  it('评论事件按内容预估', () => {
    const heights = estimateEventHeights([
      { type: 'comment', content: '短' },
      { type: 'comment', content: '长文本'.repeat(40) },
    ])
    expect(heights).toHaveLength(2)
    // 长内容至少比短内容高出 30%+
    expect(heights[1]).toBeGreaterThan(heights[0] * 1.3)
  })

  it('系统事件返回固定高度 56', () => {
    const heights = estimateEventHeights([{ type: 'system' }])
    expect(heights[0]).toBe(56)
  })

  it('空 Workflow 事件只预估系统事件高度', () => {
    expect(estimateEventHeights([{ type: 'workflow_action', content: '' }])).toEqual([56])
  })

  it('Workflow 评论事件按内容预估并预留流程标题高度', () => {
    const [short, long] = estimateEventHeights([
      { type: 'workflow_action', content: '验收通过' },
      { type: 'workflow_action', content: '详细验收结论'.repeat(50) },
    ])
    expect(short).toBeGreaterThan(56)
    expect(long).toBeGreaterThan(short)
  })

  it('任意携带 content 的非评论事件按 Markdown 正文预估高度', () => {
    const [withoutContent, withContent] = estimateEventHeights([
      { type: 'agents_updated' },
      { type: 'agents_updated', content: '## 分工说明\n\n- 负责前端'.repeat(10) },
    ])

    expect(withoutContent).toBe(56)
    expect(withContent).toBeGreaterThan(withoutContent)
  })

  it('混合事件正确区分', () => {
    const heights = estimateEventHeights([
      { type: 'comment', content: '文字' },
      { type: 'system' },
      { type: 'comment', content: '文字'.repeat(50) },
    ])
    expect(heights).toHaveLength(3)
    expect(heights[0]).toBeGreaterThan(56)
    expect(heights[1]).toBe(56)
    expect(heights[2]).toBeGreaterThan(heights[0])
  })
})
