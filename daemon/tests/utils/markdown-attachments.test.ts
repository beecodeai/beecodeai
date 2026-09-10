/**
 * utils/markdown-attachments.ts 单元测试
 *
 * 验证 mention://attachment/ 相对路径提取：
 *  - 只识别 markdown 链接/图片语法里的 mention://attachment/
 *  - 代码块、行内代码、裸文本里的不被识别
 *  - 多个去重，list 里的也能提取
 */
import { describe, expect, it } from 'vitest'
import {
  extractAttachmentLinks,
  extractAttachmentRelpaths,
} from '../../src/utils/markdown-attachments'

describe('extractAttachmentRelpaths', () => {
  it('保留用户看到的文件名供临时凭证上下文展示', () => {
    expect(
      extractAttachmentLinks(
        '[🎫 account.env](mention://attachment/20260630/11111111-1111-4111-8111-111111111111.env)',
      ),
    ).toEqual([
      {
        relpath: '20260630/11111111-1111-4111-8111-111111111111.env',
        label: 'account.env',
      },
    ])
  })
  it('提取 markdown 图片里的 attachment 相对路径', () => {
    expect(extractAttachmentRelpaths('看图：![](mention://attachment/20260630/abc.png)')).toEqual([
      '20260630/abc.png',
    ])
  })

  it('提取 markdown 文件链接里的 attachment 相对路径', () => {
    expect(extractAttachmentRelpaths('[x.py](mention://attachment/20260630/abc.py)')).toEqual([
      '20260630/abc.py',
    ])
  })

  it('多个 attachment 全部提取并去重（保序）', () => {
    const content =
      '![](mention://attachment/20260630/a.png) ![](mention://attachment/20260630/b.png) 再 ![](mention://attachment/20260630/a.png)'
    expect(extractAttachmentRelpaths(content)).toEqual(['20260630/a.png', '20260630/b.png'])
  })

  it('代码块里的 attachment 不被提取', () => {
    const content =
      '```ts\nconst u = "mention://attachment/20260630/fake.png"\n```\n![](mention://attachment/20260630/real.png)'
    expect(extractAttachmentRelpaths(content)).toEqual(['20260630/real.png'])
  })

  it('行内代码里的 attachment 不被提取', () => {
    const content =
      '见 `mention://attachment/20260630/inline.png`，真实 ![](mention://attachment/20260630/real.png)'
    expect(extractAttachmentRelpaths(content)).toEqual(['20260630/real.png'])
  })

  it('裸文本（非链接语法）里的 attachment 不被提取', () => {
    expect(
      extractAttachmentRelpaths('这个 mention://attachment/20260630/bare.png 不是链接'),
    ).toEqual([])
  })

  it('list 里的 attachment 链接被提取', () => {
    const content =
      '- 项一 ![](mention://attachment/20260630/a.png)\n- 项二 [f](mention://attachment/20260630/b.txt)'
    expect(extractAttachmentRelpaths(content)).toEqual(['20260630/a.png', '20260630/b.txt'])
  })

  it('非 mention://attachment/ 的链接不被提取', () => {
    expect(extractAttachmentRelpaths('[x](https://example.com/a.png)')).toEqual([])
  })

  it('GFM 表格单元格里的 attachment 图片被提取', () => {
    const content = [
      '| 图 | 说明 |',
      '| --- | --- |',
      '| ![](mention://attachment/20260630/a.png) | ok |',
    ].join('\n')
    expect(extractAttachmentRelpaths(content)).toEqual(['20260630/a.png'])
  })

  it('GFM 表格单元格里的 attachment 文件链接被提取', () => {
    const content = ['| 文件 |', '| --- |', '| [f](mention://attachment/20260630/b.txt) |'].join(
      '\n',
    )
    expect(extractAttachmentRelpaths(content)).toEqual(['20260630/b.txt'])
  })

  it('空内容返回空数组', () => {
    expect(extractAttachmentRelpaths('')).toEqual([])
  })
})
