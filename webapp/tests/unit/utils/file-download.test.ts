import { afterEach, describe, expect, it, vi } from 'vitest'
import { enqueueDownload, extractFilename } from '@/plugins/file-download'

describe('extractFilename', () => {
  it('从 ?name= 提取展示名（优先）', () => {
    expect(extractFilename('https://files.example.test/download?id=a-1&name=test.zip')).toBe(
      'test.zip',
    )
  })

  it('?name= 不存在时回退 pathname basename', () => {
    expect(extractFilename('https://files.example.test/uuid.docx')).toBe('uuid.docx')
  })

  it('无效 URL 返回 "download"', () => {
    expect(extractFilename('not-a-url')).toBe('download')
  })

  it('空字符串返回 "download"', () => {
    expect(extractFilename('')).toBe('download')
  })

  it('?name= 包含特殊字符时正常提取', () => {
    expect(extractFilename('https://files.example.test/download?id=a-1&name=hello world.pdf')).toBe(
      'hello world.pdf',
    )
  })
})

describe('enqueueDownload web fallback', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('opens a canonical Attachment GET URL without adding query parameters', async () => {
    delete (window as unknown as { Capacitor?: unknown }).Capacitor
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const url =
      'https://server.test/api/attachment/20260814/0198a123-4567-7890-abcd-ef0123456789.bin'

    await enqueueDownload({ url })

    expect(open).toHaveBeenCalledWith(url, '_blank', 'noopener,noreferrer')
  })
})
