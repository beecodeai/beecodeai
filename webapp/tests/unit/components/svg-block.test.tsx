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
