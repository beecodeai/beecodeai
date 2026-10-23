import { describe, expect, it } from 'vitest'
import { dispositionForMediaType, isOfficeDisposition, mimeMainType } from '@/utils/file-type'

describe('mimeMainType', () => {
  it('剥离 charset 参数', () => {
    expect(mimeMainType('text/tab-separated-values; charset=utf-8')).toBe(
      'text/tab-separated-values',
    )
  })
  it('空值返回空串', () => {
    expect(mimeMainType(null)).toBe('')
    expect(mimeMainType(undefined)).toBe('')
  })
})

describe('dispositionForMediaType', () => {
  it('text/markdown 进入 Markdown 专用渲染', () => {
    expect(dispositionForMediaType('text/markdown; charset=utf-8')).toBe('markdown')
  })

  it('text/html 进入 App 内 iframe 文档预览', () => {
    expect(dispositionForMediaType('text/html; charset=utf-8')).toBe('html')
    expect(dispositionForMediaType('text/HTML')).toBe('html')
  })

  it('CSV / TSV 进入分隔文本表格预览', () => {
    expect(dispositionForMediaType('text/tab-separated-values; charset=utf-8')).toBe('delimited')
    expect(dispositionForMediaType('text/csv')).toBe('delimited')
    expect(dispositionForMediaType('text/CSV; charset=utf-8')).toBe('delimited')
  })

  it('其余 text/* 统一文本预览', () => {
    expect(dispositionForMediaType('text/plain')).toBe('text')
    expect(dispositionForMediaType('text/css')).toBe('text')
    expect(dispositionForMediaType('text/yaml')).toBe('text')
    expect(dispositionForMediaType('text/x-python')).toBe('text')
    expect(dispositionForMediaType('text/javascript')).toBe('text')
  })

  it('封闭文本型 application MIME 进入文本预览', () => {
    expect(dispositionForMediaType('application/json')).toBe('text')
    expect(dispositionForMediaType('application/xml')).toBe('text')
    expect(dispositionForMediaType('application/javascript')).toBe('text')
    expect(dispositionForMediaType('application/typescript')).toBe('text')
    expect(dispositionForMediaType('application/node')).toBe('text')
    expect(dispositionForMediaType('application/toml')).toBe('text')
    expect(dispositionForMediaType('application/sql')).toBe('text')
    expect(dispositionForMediaType('application/x-sh')).toBe('text')
    expect(dispositionForMediaType('application/x-httpd-php')).toBe('text')
    expect(dispositionForMediaType('application/x-ndjson')).toBe('text')
  })

  it('未列入白名单的 application 文本类型仍走外部（bat 在 Server 按扩展名修正）', () => {
    expect(dispositionForMediaType('application/x-msdownload')).toBe('external')
    expect(dispositionForMediaType('application/vnd.dart')).toBe('external')
    expect(dispositionForMediaType('application/x-perl')).toBe('external')
  })

  it('带 +json/+xml 后缀的类型进入文本预览', () => {
    expect(dispositionForMediaType('application/problem+json')).toBe('text')
    expect(dispositionForMediaType('application/atom+xml')).toBe('text')
  })

  it('图片类型进入 App 内图片预览', () => {
    expect(dispositionForMediaType('image/png')).toBe('image')
    expect(dispositionForMediaType('image/svg+xml')).toBe('image')
    expect(dispositionForMediaType('image/gif')).toBe('image')
  })

  it('视频 / 音频进入 App 内媒体播放', () => {
    expect(dispositionForMediaType('video/mp4')).toBe('media')
    expect(dispositionForMediaType('video/webm')).toBe('media')
    expect(dispositionForMediaType('audio/mpeg')).toBe('media')
    expect(dispositionForMediaType('audio/mp4')).toBe('media')
  })

  it('application/pdf 进入 App 内 PDF.js 预览', () => {
    expect(dispositionForMediaType('application/pdf')).toBe('pdf')
    expect(dispositionForMediaType('application/PDF')).toBe('pdf')
  })

  it('Office 新格式进入对应预览类型', () => {
    expect(
      dispositionForMediaType('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
    ).toBe('spreadsheet')
    expect(dispositionForMediaType('application/vnd.ms-excel')).toBe('spreadsheet')
    expect(dispositionForMediaType('application/vnd.ms-excel.sheet.macroenabled.12')).toBe(
      'spreadsheet',
    )
    expect(dispositionForMediaType('application/vnd.ms-excel.sheet.binary.macroenabled.12')).toBe(
      'spreadsheet',
    )
    expect(dispositionForMediaType('application/vnd.oasis.opendocument.spreadsheet')).toBe(
      'spreadsheet',
    )
    expect(
      dispositionForMediaType(
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ),
    ).toBe('docx')
    expect(dispositionForMediaType('application/msword')).toBe('doc')
    expect(
      dispositionForMediaType(
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      ),
    ).toBe('pptx')
  })

  it('旧版 PPT（二进制）仍走外部打开/下载', () => {
    expect(dispositionForMediaType('application/vnd.ms-powerpoint')).toBe('external')
  })

  it('非文本且非图片类型走外部打开/下载', () => {
    expect(dispositionForMediaType('application/octet-stream')).toBe('external')
    expect(dispositionForMediaType('application/zip')).toBe('external')
  })

  it('缺失或空 Content-Type 兜底外部打开', () => {
    expect(dispositionForMediaType(null)).toBe('external')
    expect(dispositionForMediaType('')).toBe('external')
  })
})

describe('isOfficeDisposition', () => {
  it('对表格 / 分隔文本 / Office 预览类型为真', () => {
    for (const disposition of ['spreadsheet', 'delimited', 'docx', 'doc', 'pptx'] as const) {
      expect(isOfficeDisposition(disposition)).toBe(true)
    }
    for (const disposition of [
      'markdown',
      'text',
      'html',
      'pdf',
      'image',
      'media',
      'external',
    ] as const) {
      expect(isOfficeDisposition(disposition)).toBe(false)
    }
  })
})
