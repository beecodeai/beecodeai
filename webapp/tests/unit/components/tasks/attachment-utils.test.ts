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
  getCredentialMarkdown,
  getFileIcon,
  sanitizeLinkText,
  truncateName,
  type UploadedAttachment,
} from '@/components/tasks/attachment-utils.js'
import { withExtensionFallback } from '@/utils/file-resource-url'

const IMG: UploadedAttachment = {
  contentRef: 'mention://attachment/img-1',
  name: 'screenshot.png',
  previewUrl: '',
  type: 'image',
}
const FILE: UploadedAttachment = {
  contentRef: 'mention://attachment/file-1',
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

/** round-trip 测试：原始文件名 → 白名单清理 → getAttachmentMarkdown → remark 解析 → 断言渲染后的文字等于清理结果（去掉转义） */
function verifyRoundTrip(originalName: string, type: 'image' | 'file' = 'file') {
  const safeName = sanitizeLinkText(originalName).replace(/\\_/g, '_')
  const markdown = getAttachmentMarkdown([
    { contentRef: 'mention://attachment/att-test', name: originalName, previewUrl: '', type },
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
  it('ods → 组件', () => expectComponent('data.ods'))
  it('xlsb → 组件', () => expectComponent('data.xlsb'))
  it('xlsm → 组件', () => expectComponent('data.xlsm'))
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
  })
  it('文件内容中的 emoji/非 ASCII 保留，首尾符号被去掉', () => {
    expect(sanitizeLinkText('🎉party.docx')).toBe('party.docx')
    expect(sanitizeLinkText('café.pdf')).toBe('café.pdf')
  })
  it('中间 Unicode 标点保留，首尾标点去掉', () => {
    expect(sanitizeLinkText('【报告】——v2.docx')).toBe('报告】——v2.docx')
  })
  it('保留 ASCII 字母数字 . - ( ) 空格', () => {
    expect(sanitizeLinkText('Screen Shot (v1.0).png')).toBe('Screen Shot (v1.0).png')
  })
  it('移除 ASCII 无意义/危险符号：# $ % @ ^ = | : /', () => {
    expect(sanitizeLinkText('#专题|v2@2024.xlsx')).toBe('专题v22024.xlsx')
    expect(sanitizeLinkText('cost$50%=x^2.docx')).toBe('cost50x2.docx')
    expect(sanitizeLinkText('http://host/path')).toBe('httphostpath')
  })
  it('移除 markdown 特殊字符（_ 按下划线转义）：\\ [ ] * _ ` ~ < > ! &', () => {
    expect(sanitizeLinkText('a\\[b]c*d_e`f~g!h<i>j&k')).toBe('abcd\\_efghijk')
  })
  it('下划线按下划线转义，不做规范化', () => {
    expect(sanitizeLinkText('sshd_config')).toBe('sshd\\_config')
    expect(sanitizeLinkText('.bash_profile')).toBe('.bash\\_profile')
    expect(sanitizeLinkText('my_file_name.pdf')).toBe('my\\_file\\_name.pdf')
    expect(sanitizeLinkText('__init__.py')).toBe('\\_\\_init\\_\\_.py')
    expect(sanitizeLinkText('_report_.pdf')).toBe('\\_report\\_.pdf')
  })
  it('移除控制字符 \\n \\r', () => {
    expect(sanitizeLinkText('a\nb')).toBe('ab')
    expect(sanitizeLinkText('a\rb')).toBe('ab')
  })
  it('doc](url) 注入失效', () => {
    expect(sanitizeLinkText('doc](http://evil.com).pdf')).toBe('doc(httpevil.com).pdf')
  })
})

describe('getCredentialMarkdown', () => {
  it('生成 [🎫 name](mention://credential/<id>)', () => {
    expect(getCredentialMarkdown([{ credentialId: 42, name: 'secret.env' }])).toBe(
      '[🎫 secret.env](mention://credential/42)',
    )
  })
  it('名字经 sanitizeLinkText 清理', () => {
    expect(getCredentialMarkdown([{ credentialId: 7, name: '_x_.env' }])).toBe(
      '[🎫 \\_x\\_.env](mention://credential/7)',
    )
  })
})

describe('getAttachmentMarkdown', () => {
  it('空数组返回空字符串', () => {
    expect(getAttachmentMarkdown([])).toBe('')
  })
  it('图片生成 ![](mention://attachment/<id>) 语法', () => {
    expect(getAttachmentMarkdown([IMG])).toBe('![screenshot.png](mention://attachment/img-1)')
  })
  it('文件生成 [name](mention://attachment/<id>) 语法', () => {
    expect(getAttachmentMarkdown([FILE])).toBe('[report.pdf](mention://attachment/file-1)')
  })
  it('文件名下划线按下划线转义输出', () => {
    expect(getAttachmentMarkdown([{ ...FILE, name: 'sshd_config' }])).toBe(
      '[sshd\\_config](mention://attachment/file-1)',
    )
  })
  it('混合附件分别生成对应语法', () => {
    const result = getAttachmentMarkdown([IMG, FILE])
    const lines = result.split('\n')
    expect(lines[0]).toContain('![')
    expect(lines[1]).not.toContain('![')
  })
  it('文件名含特殊字符时清理，url 保持 mention://attachment/', () => {
    const result = getAttachmentMarkdown([{ ...FILE, name: 'a]b*.pdf' }])
    expect(result).toContain('(mention://attachment/file-1)')
    expect(result).toContain('[ab.pdf]')
  })
  it('文件名含 ](恶意 URL) 时清理，url 不受影响', () => {
    const result = getAttachmentMarkdown([{ ...FILE, name: 'doc](http://evil.com).pdf' }])
    expect(result).toContain('(mention://attachment/file-1)')
    expect(result).toContain('[doc(httpevil.com).pdf]')
  })
})

describe('显示名/下载名保真', () => {
  function displayName(name: string, ext: string) {
    const ref = `mention://attachment/1.${ext}`
    const markdown = getAttachmentMarkdown([
      { contentRef: ref, name, previewUrl: '', type: 'file' },
    ])
    return withExtensionFallback(extractLinkText(markdown) ?? '', ref)
  }

  it('无扩展名文件（.bin 占位）', () => {
    expect(displayName('sshd_config', 'bin')).toBe('sshd_config')
    expect(displayName('.bash_profile', 'bin')).toBe('.bash_profile')
    expect(displayName('__init__.py', 'bin')).toBe('__init__.py')
  })
  it('普通带下划线文件名', () => {
    expect(displayName('my_file_name.pdf', 'pdf')).toBe('my_file_name.pdf')
  })
  it('图片 alt 同样保真', () => {
    const ref = 'mention://attachment/1.png'
    const markdown = getAttachmentMarkdown([
      { contentRef: ref, name: 'my_pic.png', previewUrl: '', type: 'image' },
    ])
    expect(withExtensionFallback(extractLinkText(markdown) ?? '', ref)).toBe('my_pic.png')
  })
})

describe('round-trip：remark-parse 解析验证', () => {
  it('普通文件名', () => verifyRoundTrip('report.pdf'))
  it('中文', () => verifyRoundTrip('最终版v2.docx'))
  it('空格括号横线', () => verifyRoundTrip('Screen Shot (1).png'))
  it('移除 ]', () => verifyRoundTrip('a]b.docx'))
  it('移除 *', () => verifyRoundTrip('a*b*c.docx'))
  it('移除反引号', () => verifyRoundTrip('a`code`.docx'))
  it('保留下划线（首尾）', () => verifyRoundTrip('_report_.pdf'))
  it('保留下划线（首尾，夹中文）', () => verifyRoundTrip('_a_b_c_.docx'))
  it('保留下划线（词内）', () => verifyRoundTrip('sshd_config'))
  it('保留下划线（点文件）', () => verifyRoundTrip('.bash_profile'))
  it('保留下划线（普通文件）', () => verifyRoundTrip('my_file_name.pdf'))
  it('保留下划线（双下划线）', () => verifyRoundTrip('__init__.py'))
  it('移除 !', () => verifyRoundTrip('!important.docx'))
  it('移除 \\', () => verifyRoundTrip('path\\to.docx'))
  it('移除注入字符 : /', () => verifyRoundTrip('doc](http://evil.com).pdf'))
  it('混合特殊字符', () => verifyRoundTrip('a*b`c[d]e_f~g!h<i.docx'))
  it('图片类型', () => verifyRoundTrip('a*b!c.png', 'image'))
})
