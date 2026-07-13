/**
 * attachment-utils 工具函数单元测试
 *
 * 测试：getFileIcon, truncateName, sanitizeLinkText, getAttachmentMarkdown
 */
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { gfm } from 'micromark-extension-gfm'
import { describe, expect, it } from 'vitest'
import {
  getAttachmentMarkdown,
  getFileIcon,
  sanitizeLinkText,
  truncateName,
  type UploadedAttachment,
} from '@/components/tasks/attachment-utils.js'

const IMG: UploadedAttachment = {
  path: '20260713/uuid.png',
  name: 'screenshot.png',
  previewUrl: '',
  type: 'image',
}
const FILE: UploadedAttachment = {
  path: '20260713/uuid.pdf',
  name: 'report.pdf',
  previewUrl: '',
  type: 'file',
}

/** 解析 markdown 字符串，提取第一个 link/image 节点的文本 */
function extractLinkText(md: string): string | null {
  const tree = fromMarkdown(md, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  })
  for (const node of tree.children) {
    if (node.type === 'paragraph') {
      for (const child of (node as { children: unknown[] }).children) {
        const c = child as { type: string; alt?: string; children?: { value: string }[] }
        if (c.type === 'link') {
          return (c.children ?? []).map((t) => t.value).join('')
        }
        if (c.type === 'image') {
          return c.alt ?? null
        }
      }
    }
  }
  return null
}

/** round-trip 测试：原始文件名 → 白名单清理 → getAttachmentMarkdown → remark 解析 → 断言等于清理后文本 */
function verifyRoundTrip(originalName: string, type: 'image' | 'file' = 'file') {
  const safeName = sanitizeLinkText(originalName)
  const markdown = getAttachmentMarkdown([
    { path: 'test/uuid.bin', name: originalName, previewUrl: '', type },
  ])
  const parsed = extractLinkText(markdown)
  expect(parsed).toBe(safeName)
}

describe('getFileIcon', () => {
  function expectComponent(name: string) {
    const result = getFileIcon(name)
    expect(typeof result).toBe('object')
    expect(result).toBeTruthy()
  }

  it('pdf → 组件', () => expectComponent('doc.pdf'))
  it('docx → 组件', () => expectComponent('doc.docx'))
  it('md → 组件', () => expectComponent('readme.md'))
  it('xlsx → 组件', () => expectComponent('data.xlsx'))
  it('csv → 组件', () => expectComponent('data.csv'))
  it('pptx → 组件', () => expectComponent('slides.pptx'))
  it('zip → 组件', () => expectComponent('archive.zip'))
  it('mp4 → 组件', () => expectComponent('video.mp4'))
  it('mp3 → 组件', () => expectComponent('audio.mp3'))
  it('html → 组件', () => expectComponent('page.html'))
  it('tsx → 组件', () => expectComponent('App.tsx'))
  it('无扩展名 → 组件', () => expectComponent('noext'))
  it('未知扩展名 → 组件', () => expectComponent('data.xyz'))

  it('不同扩展名返回不同图标组件', () => {
    const pdfIcon = getFileIcon('doc.pdf')
    const zipIcon = getFileIcon('archive.zip')
    const mp4Icon = getFileIcon('video.mp4')
    expect(pdfIcon).not.toBe(zipIcon)
    expect(zipIcon).not.toBe(mp4Icon)
    expect(pdfIcon).not.toBe(mp4Icon)
  })
})

describe('truncateName', () => {
  it('短文件名不截断', () => expect(truncateName('a.txt')).toBe('a.txt'))
  it('超长文件名截断', () => expect(truncateName('abcde.txt')).toBe('ab….txt'))
  it('长文件名截断', () => expect(truncateName('verylongname.txt')).toBe('ve….txt'))
  it('无扩展名截断', () => expect(truncateName('verylongname')).toBe('verylo…'))
  it('扩展名很长也截断', () => expect(truncateName('x.verylongext')).toBe('x.very…'))
})

describe('sanitizeLinkText', () => {
  it('普通文件名不变', () => {
    expect(sanitizeLinkText('report.pdf')).toBe('report.pdf')
  })
  it('CJK 全部保留', () => {
    expect(sanitizeLinkText('最終レポートv2.docx')).toBe('最終レポートv2.docx')
    expect(sanitizeLinkText('보고서.pdf')).toBe('보고서.pdf')
  })
  it('非 ASCII Unicode 全部保留', () => {
    expect(sanitizeLinkText('🎉party.docx')).toBe('🎉party.docx')
    expect(sanitizeLinkText('café.pdf')).toBe('café.pdf')
    expect(sanitizeLinkText('a\u200Bb.docx')).toBe('a\u200Bb.docx') // 零宽空格
  })
  it('移除 ASCII markdown 特殊字符', () => {
    expect(sanitizeLinkText('a\\[b]c*d_e`f~g!h<i>j|k#l&m')).toBe('abcdefghijklm')
  })
  it('移除 _（emphasis 边界风险）', () => {
    expect(sanitizeLinkText('_report_.pdf')).toBe('report.pdf')
    expect(sanitizeLinkText('my_file-123.v2.docx')).toBe('myfile-123.v2.docx')
  })
  it('移除 ASCII 控制字符', () => {
    expect(sanitizeLinkText('a\nb')).toBe('ab')
    expect(sanitizeLinkText('a\tb')).toBe('ab')
  })
  it(': / ( ) . - 空格等安全 ASCII 全部保留', () => {
    expect(sanitizeLinkText('Screen Shot (1).png')).toBe('Screen Shot (1).png')
    expect(sanitizeLinkText('http://host/path')).toBe('http://host/path')
  })
  it('doc](url) 注入：移除 ] 即可防止', () => {
    expect(sanitizeLinkText('doc](http://evil.com).pdf')).toBe('doc(http://evil.com).pdf')
  })
})

describe('getAttachmentMarkdown', () => {
  it('空数组返回空字符串', () => {
    expect(getAttachmentMarkdown([])).toBe('')
  })
  it('图片生成 ![](attachment://path) 语法', () => {
    expect(getAttachmentMarkdown([IMG])).toBe('![screenshot.png](attachment://20260713/uuid.png)')
  })
  it('文件生成 [name](attachment://path) 语法', () => {
    expect(getAttachmentMarkdown([FILE])).toBe('[report.pdf](attachment://20260713/uuid.pdf)')
  })
  it('混合附件分别生成对应语法', () => {
    const result = getAttachmentMarkdown([IMG, FILE])
    const lines = result.split('\n')
    expect(lines[0]).toContain('![')
    expect(lines[1]).not.toContain('![')
  })
  it('文件名含特殊字符时清理，url 保持 attachment://', () => {
    const result = getAttachmentMarkdown([{ ...FILE, name: 'a]b*.pdf' }])
    expect(result).toContain('(attachment://20260713/uuid.pdf)')
    expect(result).toContain('[ab.pdf]')
  })
  it('文件名含 ](恶意 URL) 时清理，url 不受影响', () => {
    const result = getAttachmentMarkdown([{ ...FILE, name: 'doc](http://evil.com).pdf' }])
    expect(result).toContain('(attachment://20260713/uuid.pdf)')
    expect(result).toContain('[doc(http://evil.com).pdf]')
  })
})

describe('round-trip：remark-parse 解析验证', () => {
  it('普通文件名', () => verifyRoundTrip('report.pdf'))
  it('中文', () => verifyRoundTrip('最终版v2.docx'))
  it('空格括号横线', () => verifyRoundTrip('Screen Shot (1).png'))
  it('移除 ]', () => verifyRoundTrip('a]b.docx'))
  it('移除 *', () => verifyRoundTrip('a*b*c.docx'))
  it('移除反引号', () => verifyRoundTrip('a`code`.docx'))
  it('移除 _ 预防 emphasis', () => verifyRoundTrip('_report_.pdf'))
  it('移除 _ 边界（夹中文）', () => verifyRoundTrip('_a_b_c_.docx'))
  it('移除 !', () => verifyRoundTrip('!important.docx'))
  it('移除 \\', () => verifyRoundTrip('path\\to.docx'))
  it('移除注入字符 : /', () => verifyRoundTrip('doc](http://evil.com).pdf'))
  it('混合特殊字符', () => verifyRoundTrip('a*b`c[d]e_f~g!h<i.docx'))
  it('图片类型', () => verifyRoundTrip('a*b!c.png', 'image'))
})
