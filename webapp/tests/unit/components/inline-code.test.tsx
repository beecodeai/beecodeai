import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { InlineCode } from '@/components/markdown/inline-code'

const { copy } = vi.hoisted(() => ({ copy: vi.fn() }))
vi.mock('@/hooks/use-clipboard', () => ({ useClipboard: () => ({ copy, copied: false }) }))

describe('InlineCode', () => {
  it('renders a color chip for a color value', () => {
    render(<InlineCode>{'#1976d2'}</InlineCode>)
    const chip = screen.getByRole('button', { name: '颜色 #1976d2，点击复制' })
    expect(chip).toHaveStyle({ backgroundColor: '#1976d2' })
  })

  it('does not render a chip for non-color text', () => {
    render(<InlineCode>{'console.log'}</InlineCode>)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('does not render a chip for a #number reference', () => {
    render(<InlineCode>{'#731'}</InlineCode>)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('copies the color value on click', () => {
    render(<InlineCode>{'rgb(25,118,210)'}</InlineCode>)
    fireEvent.click(screen.getByRole('button'))
    expect(copy).toHaveBeenCalledWith('rgb(25,118,210)')
  })
})
