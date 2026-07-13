/**
 * attachment-utils 工具函数单元测试
 *
 * 测试：getFileIcon, truncateName, escapeLinkText, getAttachmentMarkdown
 */
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { gfm } from 'micromark-extension-gfm'
import { describe, expect, it } from 'vitest'
import {
  escapeLinkText,
  getAttachmentMarkdown,
  getFileIcon,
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

/** round-trip 测试：原始文件名 → getAttachmentMarkdown → remark 解析 → 验证还原 */
function roundTripRoundTrip(originalName: string, type: 'image' | 'file' = 'file') {
  const markdown = getAttachmentMarkdown([
    { path: 'test/uuid.bin', name: originalName, previewUrl: '', type },
  ])
  const parsed = extractLinkText(markdown)
  expect(parsed).toBe(originalName)
}

describe('getFileIcon', () => {
  /** 辅助：验证返回的是 React 组件对象（ForwardRef 是 object 而非 function） */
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
  it('短文件名不截断', () => {
    expect(truncateName('a.txt')).toBe('a.txt')
  })
  it('超长文件名截断（maxLen=6 默认）', () => {
    expect(truncateName('abcde.txt')).toBe('ab….txt')
  })
  it('长文件名截断', () => {
    expect(truncateName('verylongname.txt')).toBe('ve….txt')
  })
  it('无扩展名截断', () => {
    expect(truncateName('verylongname')).toBe('verylo…')
  })
  it('扩展名很长也截断', () => {
    expect(truncateName('x.verylongext')).toBe('x.very…')
  })
})

describe('escapeLinkText', () => {
  it('普通文件名不转义', () => {
    expect(escapeLinkText('report.pdf')).toBe('report.pdf')
  })
  it('转义反斜杠', () => {
    expect(escapeLinkText('test\\name.pdf')).toBe('test\\\\name.pdf')
  })
  it('转义方括号', () => {
    expect(escapeLinkText('a]b.docx')).toBe('a\\]b.docx')
  })
  it('转义 [', () => {
    expect(escapeLinkText('a[b.docx')).toBe('a\\[b.docx')
  })
  it('转义 * 防止 emphasis', () => {
    expect(escapeLinkText('a*b.docx')).toBe('a\\*b.docx')
  })
  it('转义 _ 防止 emphasis', () => {
    expect(escapeLinkText('a_b.docx')).toBe('a\\_b.docx')
  })
  it('转义反引号防止行内代码', () => {
    expect(escapeLinkText('a`code`.docx')).toBe('a\\`code\\`.docx')
  })
  it('转义 ~ 防止删除线', () => {
    expect(escapeLinkText('a~b.docx')).toBe('a\\~b.docx')
  })
  it('转义 < 防止 HTML', () => {
    expect(escapeLinkText('a<b.docx')).toBe('a\\<b.docx')
  })
  it('转义 ! 防止图片', () => {
    expect(escapeLinkText('!screenshot.png')).toBe('\\!screenshot.png')
  })
  it('转义多个特殊字符', () => {
    expect(escapeLinkText('a*[b]c`d')).toBe('a\\*\\[b\\]c\\`d')
  })
  it('文件名含 ]( 时转义 ] 防止形成链接语法', () => {
    const escaped = escapeLinkText('test](evil)')
    expect(escaped).toBe('test\\](evil)')
  })
  it('普通字符不转义（_ 除外）', () => {
    const input = 'normal_name-123.v2.docx'
    expect(escapeLinkText(input)).toBe('normal\\_name-123.v2.docx')
  })
})

describe('getAttachmentMarkdown', () => {
  it('空数组返回空字符串', () => {
    expect(getAttachmentMarkdown([])).toBe('')
  })

  it('图片生成 ![](attachment://path) 语法', () => {
    const result = getAttachmentMarkdown([IMG])
    expect(result).toBe('![screenshot.png](attachment://20260713/uuid.png)')
  })

  it('文件生成 [name](attachment://path) 语法', () => {
    const result = getAttachmentMarkdown([FILE])
    expect(result).toBe('[report.pdf](attachment://20260713/uuid.pdf)')
  })

  it('混合附件分别生成对应语法', () => {
    const result = getAttachmentMarkdown([IMG, FILE])
    const lines = result.split('\n')
    expect(lines[0]).toContain('![')
    expect(lines[0]).toContain('screenshot.png')
    expect(lines[1]).not.toContain('![')
    expect(lines[1]).toContain('[report.pdf]')
  })

  it('文件名含 ] 时转义，链接 url 保持 attachment://', () => {
    const result = getAttachmentMarkdown([{ ...FILE, name: 'a]b.pdf' }])
    expect(result).toBe('[a\\]b.pdf](attachment://20260713/uuid.pdf)')
  })

  it('文件名含 ](恶意 URL) 时不注入，url 仍为 attachment://', () => {
    const result = getAttachmentMarkdown([{ ...FILE, name: 'doc](http://evil.com).pdf' }])
    expect(result).toContain('(attachment://20260713/uuid.pdf)')
    expect(result).toContain('[doc\\]')
  })

  it('文件名含 [v2] 时转义方括号', () => {
    const result = getAttachmentMarkdown([{ ...FILE, name: 'report[v2].pdf' }])
    expect(result).toContain('[report\\[v2\\].pdf]')
    expect(result).toContain('(attachment://')
  })
})

describe('round-trip：remark-parse 解析验证转义完整性', () => {
  it('普通文件名还原', () => {
    roundTripRoundTrip('report.pdf')
  })
  it('含方括号', () => {
    roundTripRoundTrip('a]b.docx')
    roundTripRoundTrip('a[b.docx')
    roundTripRoundTrip('数据[v2].xlsx')
  })
  it('含 * emphasis', () => {
    roundTripRoundTrip('a*b.docx')
    roundTripRoundTrip('a*b*c.docx')
    roundTripRoundTrip('最终版*v2.docx')
  })
  it('含 _ emphasis', () => {
    roundTripRoundTrip('a_b.docx')
    roundTripRoundTrip('my_report_v2.pdf')
  })
  it('含反引号', () => {
    roundTripRoundTrip('a`code`.docx')
    roundTripRoundTrip('截图`1`.png')
  })
  it('含 ~ 删除线', () => {
    roundTripRoundTrip('a~b.docx')
  })
  it('含 < HTML', () => {
    roundTripRoundTrip('a<b.docx')
  })
  it('含 ! 图片', () => {
    roundTripRoundTrip('!important.docx')
  })
  it('含反斜杠', () => {
    roundTripRoundTrip('path\\to.docx')
  })
  it('混合特殊字符', () => {
    roundTripRoundTrip('a*b`c[d]e_f~g!h<i.docx')
  })
  it('图片类型 round-trip', () => {
    roundTripRoundTrip('a*b!c.png', 'image')
  })
})
