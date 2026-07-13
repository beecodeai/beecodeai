/**
 * attachment-upload 工具函数单元测试
 *
 * 测试：getFileIcon, truncateName, escapeLinkText, getAttachmentMarkdown
 */
import { describe, expect, it } from 'vitest'
import {
  escapeLinkText,
  getAttachmentMarkdown,
  getFileIcon,
  truncateName,
  type UploadedAttachment,
} from '@/components/tasks/attachment-upload.js'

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
    // 不同类型返回不同组件引用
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
  it('转义多个特殊字符', () => {
    expect(escapeLinkText('a[b]c\\d')).toBe('a\\[b\\]c\\\\d')
  })
  it('文件名含 ]( 时转义 ] 防止形成链接语法', () => {
    // ] 被转义为 \]，markdown 解析器把 \] 当作 escaped bracket，不再闭合链接
    const escaped = escapeLinkText('test](evil)')
    expect(escaped).toBe('test\\](evil)')
  })
  it('仅转义  [ ]，不转义其他字符', () => {
    const input = 'normal_name-123.v2.docx'
    expect(escapeLinkText(input)).toBe(input)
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
