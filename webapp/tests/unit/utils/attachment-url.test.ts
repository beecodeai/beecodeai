/**
 * attachment-url.test.ts — attachment:// URL 构造单元测试
 */
import { describe, expect, it, vi } from 'vitest'
import {
  buildAttachmentUrl,
  extractStoredFilename,
  getAttachmentPath,
  isAttachmentUrl,
  resolveAttachmentSrc,
  withExtensionFallback,
} from '@/utils/attachment-url'

// Mock getServerUrl
vi.mock('@/services/server-url', () => ({
  getServerUrl: () => 'http://localhost:9628',
}))

describe('isAttachmentUrl', () => {
  it('attachment:// 协议返回 true', () => {
    expect(isAttachmentUrl('attachment://20260715/uuid.pdf')).toBe(true)
  })

  it('http 协议返回 false', () => {
    expect(isAttachmentUrl('http://example.com/file.pdf')).toBe(false)
  })

  it('undefined 返回 false', () => {
    expect(isAttachmentUrl(undefined)).toBe(false)
  })
})

describe('getAttachmentPath', () => {
  it('提取相对路径', () => {
    expect(getAttachmentPath('attachment://20260715/uuid.pdf')).toBe('20260715/uuid.pdf')
  })
})

describe('extractStoredFilename', () => {
  it('提取最后一段文件名', () => {
    expect(extractStoredFilename('attachment://20260715/uuid.pdf')).toBe('uuid.pdf')
  })

  it('深度路径也取最后一段', () => {
    expect(extractStoredFilename('attachment://20260715/sub/f.txt')).toBe('f.txt')
  })
})

describe('buildAttachmentUrl', () => {
  it('将 attachment:// 转为 HTTP URL + ?name=', () => {
    const url = buildAttachmentUrl('attachment://20260715/uuid.pdf', 'report.pdf')
    expect(url).toContain('http://localhost:9628/uploads/20260715/uuid.pdf')
    expect(url).toContain('?name=report.pdf')
  })

  it('download=1 时追加 &download=1', () => {
    const url = buildAttachmentUrl('attachment://20260715/uuid.pdf', 'report.pdf', {
      download: true,
    })
    expect(url).toContain('?name=report.pdf&download=1')
  })

  it('仅 download 无 name 时只加 ?download=1', () => {
    const url = buildAttachmentUrl('attachment://20260715/uuid.pdf', '', { download: true })
    expect(url).toContain('?download=1')
    expect(url).not.toContain('name=')
  })

  it('中文文件名被 encodeURIComponent 编码', () => {
    const url = buildAttachmentUrl('attachment://20260715/uuid.pdf', '报告.pdf')
    expect(url).toContain('name=%E6%8A%A5%E5%91%8A.pdf')
  })

  it('非 attachment:// 直接返回原值', () => {
    expect(buildAttachmentUrl('http://example.com/f.pdf', 'name.pdf')).toBe(
      'http://example.com/f.pdf',
    )
  })
})

describe('resolveAttachmentSrc', () => {
  it('将 attachment:// 转为 HTTP URL（无查询参数）', () => {
    const url = resolveAttachmentSrc('attachment://20260715/uuid.png')
    expect(url).toBe('http://localhost:9628/uploads/20260715/uuid.png')
  })

  it('非 attachment:// 直接返回原值', () => {
    expect(resolveAttachmentSrc('http://example.com/img.png')).toBe('http://example.com/img.png')
  })

  it('undefined 返回 undefined', () => {
    expect(resolveAttachmentSrc(undefined)).toBeUndefined()
  })
})

describe('withExtensionFallback', () => {
  it('已有扩展名不变', () => {
    expect(withExtensionFallback('report.pdf', 'attachment://20260715/uuid.pdf')).toBe('report.pdf')
  })

  it('无扩展名时从存储名追加', () => {
    expect(withExtensionFallback('点击下载', 'attachment://20260715/uuid.pdf')).toBe('点击下载.pdf')
  })

  it('空文本回退到存储名', () => {
    const result = withExtensionFallback('', 'attachment://20260715/uuid.txt')
    expect(result).toBe('uuid.txt')
  })

  it('多段扩展名保留最后一段', () => {
    expect(withExtensionFallback('存档', 'attachment://20260715/uuid.tar.gz')).toBe('存档.gz')
  })
})
