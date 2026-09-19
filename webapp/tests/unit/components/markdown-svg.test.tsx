import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { MarkdownRenderer } from '@/components/markdown/markdown-renderer'

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    file: { createAccessUrl: vi.fn(), readAccess: vi.fn() },
    attachment: { read: vi.fn() },
  }),
}))
vi.mock('@/utils/open-link', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/open-link')>()),
  openLink: vi.fn(),
  openAttachment: vi.fn(),
}))
vi.mock('@/lib/mermaid', () => ({ renderMermaid: vi.fn() }))

describe('Markdown SVG', () => {
  const svgSource = '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>'
  const fence = String.fromCharCode(96).repeat(3)

  it('renders a fenced svg block and can switch to source', () => {
    const { container } = render(
      <MarkdownRenderer content={fence + 'svg\n' + svgSource + '\n' + fence} />,
    )
    expect(container.querySelector('circle')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '原文' }))
    expect(screen.getByText(svgSource)).toBeInTheDocument()
  })

  it('renders a block-level raw svg in the body', () => {
    const { container } = render(<MarkdownRenderer content={'前文\n\n' + svgSource + '\n\n后文'} />)
    expect(container.querySelector('circle')).toBeInTheDocument()
    expect(screen.getByText('前文')).toBeInTheDocument()
    expect(screen.getByText('后文')).toBeInTheDocument()
  })

  it('keeps an inline raw svg in a sentence escaped', () => {
    const { container } = render(<MarkdownRenderer content={'图标 ' + svgSource + ' 如下'} />)
    expect(container.querySelector('circle')).toBeNull()
  })
})
