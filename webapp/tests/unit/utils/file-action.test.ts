import { describe, expect, it } from 'vitest'
import { fileActionKind } from '@/utils/file-action'

describe('fileActionKind', () => {
  it('下载类扩展名 → download', () => {
    expect(fileActionKind('20260815/build.zip')).toBe('download')
    expect(fileActionKind('报表.xlsx')).toBe('download')
    expect(fileActionKind('installer.apk')).toBe('download')
  })

  it('选择类扩展名 → choice', () => {
    expect(fileActionKind('宣传册.pdf')).toBe('choice')
    expect(fileActionKind('page.html')).toBe('choice')
    expect(fileActionKind('page.HTM')).toBe('choice')
  })

  it('其余扩展名与无后缀 → preview', () => {
    expect(fileActionKind('20260815/clip.mp4')).toBe('preview')
    expect(fileActionKind('note.md')).toBe('preview')
    expect(fileActionKind('noext')).toBe('preview')
  })

  it('大小写不敏感', () => {
    expect(fileActionKind('REPORT.PDF')).toBe('choice')
    expect(fileActionKind('ARCHIVE.ZIP')).toBe('download')
  })
})
