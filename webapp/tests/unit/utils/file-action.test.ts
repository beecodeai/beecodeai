import { describe, expect, it } from 'vitest'
import { fileActionKind, requiresDownloadChannel } from '@/utils/file-action'

describe('fileActionKind', () => {
  it('应用内可预览的表格 / Office 格式 → preview', () => {
    expect(fileActionKind('报表.xlsx')).toBe('preview')
    expect(fileActionKind('报表.xls')).toBe('preview')
    expect(fileActionKind('报表.ods')).toBe('preview')
    expect(fileActionKind('报表.xlsb')).toBe('preview')
    expect(fileActionKind('报表.xlsm')).toBe('preview')
    expect(fileActionKind('文档.docx')).toBe('preview')
    expect(fileActionKind('文档.doc')).toBe('preview')
    expect(fileActionKind('演示.pptx')).toBe('preview')
  })

  it('旧版 PPT 与压缩包/安装包 → download', () => {
    expect(fileActionKind('legacy.ppt')).toBe('download')
    expect(fileActionKind('20260815/build.zip')).toBe('download')
    expect(fileActionKind('installer.apk')).toBe('download')
  })

  it('PDF / HTML 等非下载类直接进入 App 内预览 → preview', () => {
    expect(fileActionKind('宣传册.pdf')).toBe('preview')
    expect(fileActionKind('page.html')).toBe('preview')
    expect(fileActionKind('page.HTM')).toBe('preview')
  })

  it('其余扩展名与无后缀 → preview', () => {
    expect(fileActionKind('20260815/clip.mp4')).toBe('preview')
    expect(fileActionKind('note.md')).toBe('preview')
    expect(fileActionKind('noext')).toBe('preview')
  })

  it('大小写不敏感', () => {
    expect(fileActionKind('REPORT.PDF')).toBe('preview')
    expect(fileActionKind('REPORT.XLSX')).toBe('preview')
    expect(fileActionKind('ARCHIVE.ZIP')).toBe('download')
  })
})

describe('requiresDownloadChannel', () => {
  it('Office（含旧版）/ 压缩包 / 安装包走系统下载通道', () => {
    for (const name of [
      'a.xlsx',
      'a.xls',
      'a.ods',
      'a.xlsb',
      'a.xlsm',
      'a.docx',
      'a.doc',
      'a.pptx',
      'a.ppt',
      'a.zip',
      'a.apk',
    ]) {
      expect(requiresDownloadChannel(name)).toBe(true)
    }
  })

  it('可应用内预览的 PDF / HTML / 文本不走下载通道', () => {
    expect(requiresDownloadChannel('a.pdf')).toBe(false)
    expect(requiresDownloadChannel('a.html')).toBe(false)
    expect(requiresDownloadChannel('a.md')).toBe(false)
  })

  it('无后缀与未知扩展名不走下载通道', () => {
    expect(requiresDownloadChannel('noext')).toBe(false)
    expect(requiresDownloadChannel('data.bin')).toBe(false)
  })
})
