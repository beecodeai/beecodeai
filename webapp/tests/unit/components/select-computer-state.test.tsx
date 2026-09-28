import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SelectComputerState } from '@/components/select-computer-state'

describe('SelectComputerState', () => {
  it('renders the page-specific description and calls onSelect', () => {
    const onSelect = vi.fn()
    render(
      <SelectComputerState description="选择一台电脑，查看它的用量统计" onSelect={onSelect} />,
    )

    expect(screen.getByText('请选择电脑')).toBeInTheDocument()
    expect(screen.getByText('选择一台电脑，查看它的用量统计')).toBeInTheDocument()
    screen.getByRole('button', { name: '选择电脑' }).click()
    expect(onSelect).toHaveBeenCalledTimes(1)
  })
})
