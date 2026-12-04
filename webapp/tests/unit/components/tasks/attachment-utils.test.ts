/**
 * attachment-utils 工具函数单元测试
 *
 * 测试：getFileIcon, truncateName, annotatedFileName, getCredentialMarkdown，以及输入区序列化出来的附件 Markdown
 */
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { gfm } from 'micromark-extension-gfm'
import { describe, expect, it } from 'vitest'
import { serializeToMarkdown } from '@/components/mention-editor.js'
import {
  annotatedFileName,
  getCredentialMarkdown,
  getFileIcon,
  truncateName,
} from '@/components/tasks/attachment-utils.js'
import { withExtensionFallback } from '@/utils/file-resource-url'
import { sanitizeLinkText } from '@/utils/markdown-link-text'

/**
 * 走真实序列化路径：输入区的内联附件节点 → Markdown。
 * 附件引用现在由编辑器写进正文，不再有单独的拼接函数。
 */
function attachmentMarkdown(
  name: string,
  type: 'image' | 'file',
  contentRef = 'mention://attachment/att-test',
): string {
  const node = {
    type: type === 'image' ? 'attachmentImage' : 'attachmentFile',
    attrs: { key: null, name, src: contentRef, status: 'ready', preview: null },
  }
  return serializeToMarkdown({ content: [{ type: 'paragraph', content: [node] }] })
}

const IMG_REF = 'mention://attachment/img-1'
const FILE_REF = 'mention://attachment/file-1'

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

/** round-trip 测试：原始文件名 → 白名单清理 → 编辑器序列化 → remark 解析 → 断言渲染后的文字等于清理结果（去掉转义） */
function verifyRoundTrip(originalName: string, type: 'image' | 'file' = 'file') {
  const safeName = sanitizeLinkText(originalName).replace(/\\_/g, '_')
  const markdown = attachmentMarkdown(originalName, type)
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

describe('annotatedFileName', () => {
  it('第一次标注：原名去扩展名后加 -标注', () => {
    expect(annotatedFileName('图.png')).toBe('图-标注.jpg')
    expect(annotatedFileName('图.jpg')).toBe('图-标注.jpg')
    expect(annotatedFileName('图')).toBe('图-标注.jpg')
  })

  it('已标注过的图片：序号递增，不叠加 -标注', () => {
    expect(annotatedFileName('图-标注.jpg')).toBe('图-标注2.jpg')
    expect(annotatedFileName('图-标注2.png')).toBe('图-标注3.jpg')
    expect(annotatedFileName('图-标注9')).toBe('图-标注10.jpg')
  })

  it('截图名也能和原截图区分', () => {
    expect(annotatedFileName('图片标注-20261202092100.jpg')).toBe(
      '图片标注-20261202092100-标注.jpg',
    )
  })

  it('没有可用名字时兜底为 图片-标注', () => {
    expect(annotatedFileName('')).toBe('图片-标注.jpg')
    expect(annotatedFileName('.png')).toBe('图片-标注.jpg')
  })

  it('只认末尾的 -标注 / -标注N，不误伤名字中间的标注', () => {
    expect(annotatedFileName('图-标注x.jpg')).toBe('图-标注x-标注.jpg')
    expect(annotatedFileName('标注图.jpg')).toBe('标注图-标注.jpg')
  })
})

describe('getCredentialMarkdown', () => {
  it('生成 [🔑 name](mention://credential/<id>)', () => {
    expect(getCredentialMarkdown([{ credentialId: 42, name: 'secret.env' }])).toBe(
      '[🔑 secret.env](mention://credential/42)',
    )
  })
  it('名字经 sanitizeLinkText 清理', () => {
    expect(getCredentialMarkdown([{ credentialId: 7, name: '_x_.env' }])).toBe(
      '[🔑 \\_x\\_.env](mention://credential/7)',
    )
  })
})

describe('输入区附件序列化', () => {
  it('图片生成 ![name](mention://attachment/<id>) 语法', () => {
    expect(attachmentMarkdown('screenshot.png', 'image', IMG_REF).trim()).toBe(
      '![screenshot.png](mention://attachment/img-1)',
    )
  })
  it('文件生成 [name](mention://attachment/<id>) 语法', () => {
    expect(attachmentMarkdown('report.pdf', 'file', FILE_REF)).toBe(
      '[report.pdf](mention://attachment/file-1)',
    )
  })
  it('标注后缀是中文，写进图片 alt 不被清理', () => {
    expect(attachmentMarkdown('图-标注.jpg', 'image', IMG_REF).trim()).toBe(
      '![图-标注.jpg](mention://attachment/img-1)',
    )
  })
  it('文件名下划线按下划线转义输出', () => {
    expect(attachmentMarkdown('sshd_config', 'file', FILE_REF)).toBe(
      '[sshd\\_config](mention://attachment/file-1)',
    )
  })
  it('文件名含特殊字符时清理，url 保持 mention://attachment/', () => {
    const result = attachmentMarkdown('a]b*.pdf', 'file', FILE_REF)
    expect(result).toContain('(mention://attachment/file-1)')
    expect(result).toContain('[ab.pdf]')
  })
  it('文件名含 ](恶意 URL) 时清理，url 不受影响', () => {
    const result = attachmentMarkdown('doc](http://evil.com).pdf', 'file', FILE_REF)
    expect(result).toContain('(mention://attachment/file-1)')
    expect(result).toContain('[doc(httpevil.com).pdf]')
  })
})

describe('显示名/下载名保真', () => {
  function displayName(name: string, ext: string) {
    const ref = `mention://attachment/1.${ext}`
    const markdown = attachmentMarkdown(name, 'file', ref)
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
    const markdown = attachmentMarkdown('my_pic.png', 'image', ref)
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
