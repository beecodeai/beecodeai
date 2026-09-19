import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SvgBlock, sanitizeSvgSource } from '@/components/markdown/svg-block'

const { copy } = vi.hoisted(() => ({ copy: vi.fn() }))
vi.mock('@/hooks/use-clipboard', () => ({ useClipboard: () => ({ copy, copied: false }) }))

const benign = '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="#1976d2"/></svg>'

describe('SvgBlock', () => {
  it('renders a benign SVG and can switch to source', () => {
    const { container } = render(<SvgBlock source={benign} />)
    expect(container.querySelector('circle')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '原文' }))
    expect(screen.getByText(benign)).toBeInTheDocument()
    expect(container.querySelector('circle')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '渲染' }))
    expect(container.querySelector('circle')).toBeInTheDocument()
  })

  it('shows source while streaming and does not render', () => {
    const { container } = render(<SvgBlock source={benign} isStreaming />)
    expect(container.querySelector('circle')).toBeNull()
    expect(screen.getByText(benign)).toBeInTheDocument()
  })

  it('strips scripts, event handlers and external references', () => {
    const malicious =
      '<svg viewBox="0 0 10 10" onload="alert(1)"><script>alert(1)</script><image href="http://evil.test/x.png"/><circle cx="5" cy="5" r="4"/></svg>'
    const sanitized = sanitizeSvgSource(malicious)
    expect(sanitized).not.toBeNull()
    expect(sanitized).not.toContain('script')
    expect(sanitized).not.toContain('onload')
    expect(sanitized).not.toContain('evil.test')
    expect(sanitized).toContain('<circle')
  })

  it('strips external url() even with quoted parens, escapes and image-set', () => {
    const dq = String.fromCharCode(34)
    const sq = String.fromCharCode(39)
    const bs = String.fromCharCode(92)
    const vectors = [
      '<svg viewBox="0 0 10 10"><rect width="8" height="8" fill=' +
        sq +
        'url(' +
        dq +
        'http://evil.test/bq1)a' +
        dq +
        ')' +
        sq +
        '/></svg>',
      '<svg viewBox="0 0 10 10"><rect width="8" height="8" style=' +
        sq +
        'fill:url(' +
        dq +
        'http://evil.test/bq2)a' +
        dq +
        ')' +
        sq +
        '/></svg>',
      '<svg viewBox="0 0 10 10"><rect width="8" height="8" style=' +
        sq +
        'background-image:url(' +
        dq +
        'http://evil.test/bq3)a' +
        dq +
        ')' +
        sq +
        '/></svg>',
      '<svg viewBox="0 0 10 10"><rect width="8" height="8" fill=' +
        sq +
        'url(' +
        dq +
        'http://evil.test/x' +
        bs +
        dq +
        'y' +
        dq +
        ')' +
        sq +
        '/></svg>',
      '<svg viewBox="0 0 10 10"><rect width="8" height="8" fill="url(http://evil.test/' +
        bs +
        '42esc)"/></svg>',
      '<svg viewBox="0 0 10 10"><rect width="8" height="8" fill="u' +
        bs +
        '72 l(http://evil.test/escname)"/></svg>',
      '<svg viewBox="0 0 10 10"><rect width="8" height="8" style="background-image:image-set(' +
        sq +
        'http://evil.test/is' +
        sq +
        ')"/></svg>',
      '<svg viewBox="0 0 10 10"><rect width="8" height="8" fill="url(http://evil.test/plain)"/></svg>',
      '<svg viewBox="0 0 10 10"><path d="M0 0L10 10" fill="url(http://evil.test/semi);fill:url(#safe)"/></svg>',
    ]
    for (const vector of vectors) {
      const sanitized = sanitizeSvgSource(vector)
      expect(sanitized).not.toBeNull()
      expect(sanitized).not.toContain('evil.test')
    }
  })

  it('keeps same-document url(#id) and plain paint values', () => {
    const source = [
      '<svg viewBox="0 0 10 10">',
      '<circle cx="5" cy="5" r="4" fill="url(#safe)"/>',
      '<rect x="1" y="1" width="8" height="8" style="fill:#1976d2; stroke:url(#s2)"/>',
      '</svg>',
    ].join('')
    const sanitized = sanitizeSvgSource(source)
    expect(sanitized).not.toBeNull()
    expect(sanitized).toContain('url(#safe)')
    expect(sanitized).toContain('url(#s2)')
    expect(sanitized).toContain('#1976d2')
  })

  it('falls back to source for content without an svg root', () => {
    expect(sanitizeSvgSource('<div>not svg</div>')).toBeNull()
    render(<SvgBlock source="<div>not svg</div>" />)
    expect(screen.getByText('SVG 无法渲染，已显示原文')).toBeInTheDocument()
  })

  it('copies the source', () => {
    render(<SvgBlock source={benign} />)
    fireEvent.click(screen.getByRole('button', { name: '复制源码' }))
    expect(copy).toHaveBeenCalledWith(benign)
  })
})
