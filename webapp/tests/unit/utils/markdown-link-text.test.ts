/**
 * Markdown 链接文本：清理与还原。
 *
 * 清理规则决定评论里图片 / 附件的链接文字能不能安全往返；还原决定解析回节点后
 * 文件名会不会带着反斜杠显示。
 */
import { describe, expect, it } from 'vitest'
import { restoreLinkText, sanitizeLinkText } from '@/utils/markdown-link-text'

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

describe('restoreLinkText', () => {
  it('把转义的下划线还原', () => {
    expect(restoreLinkText('my\\_file\\_name.pdf')).toBe('my_file_name.pdf')
  })
  it('没有转义时原样返回', () => {
    expect(restoreLinkText('report.pdf')).toBe('report.pdf')
  })
  it('和 sanitizeLinkText 往返稳定', () => {
    for (const name of ['report.pdf', 'sshd_config', '__init__.py', '交互稿-v3.pdf']) {
      expect(restoreLinkText(sanitizeLinkText(name))).toBe(name)
    }
  })
})
