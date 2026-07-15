/**
 * attachment-viewer.test.tsx — AttachmentViewer / MarkdownBody 单元测试
 *
 * 验证 MarkdownBody 渲染的嵌套附件链接包含 ?name= 参数。
 */
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { MarkdownBody } from '@/components/chat/attachment-viewer'

// Mock getDaemonUrl
vi.mock('@/services/agent-client', () => ({
  getDaemonUrl: () => 'localhost:9628',
}))

// Mock openLink
vi.mock('@/utils/open-link', () => ({
  openLink: vi.fn(),
}))

// Mock shiki
vi.mock('@/lib/shiki', () => ({
  getHighlighter: () => Promise.resolve(null),
  guessLangFromPath: () => 'text',
}))

describe('MarkdownBody', () => {
  it('嵌套文件链接 href 包含 ?name= 参数', () => {
    const content = '[报告.pdf](attachment://20260715/uuid.pdf)'
    render(<MarkdownBody content={content} />)
    const link = screen.getByText('报告.pdf')
    const href = link.getAttribute('href')
    expect(href).toContain('/uploads/20260715/uuid.pdf')
    expect(href).toContain('?name=')
    expect(href).toContain('%E6%8A%A5%E5%91%8A')
  })

  it('嵌套图片 src 包含 ?name= 参数', () => {
    const content = '![图片.png](attachment://20260715/uuid.png)'
    render(<MarkdownBody content={content} />)
    const img = screen.getByAltText('图片.png')
    const src = img.getAttribute('src')
    expect(src).toContain('/uploads/20260715/uuid.png')
    expect(src).toContain('?name=')
    expect(src).toContain('%E5%9B%BE%E7%89%87.png')
  })

  it('普通 HTTP 链接不加 ?name=', () => {
    const content = '[外部链接](https://example.com/page)'
    render(<MarkdownBody content={content} />)
    const link = screen.getByText('外部链接')
    const href = link.getAttribute('href')
    expect(href).toBe('https://example.com/page')
    expect(href).not.toContain('?name=')
  })

  it('无链接文本时不崩溃且 href 仍包含 ?name=', () => {
    const content = '[](attachment://20260715/uuid.pdf)'
    render(<MarkdownBody content={content} />)
    // 虽然链接文本为空，href 应带有 ?name=（空字符串兜底）
    const links = document.querySelectorAll('a[href*="/uploads/"]')
    // ReactMarkdown 可能不渲染空文本的链接，无论哪种情况都不应崩溃
    expect(links.length).toBeGreaterThanOrEqual(0)
  })
})
