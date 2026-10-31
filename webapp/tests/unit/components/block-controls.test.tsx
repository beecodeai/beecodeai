import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { CopyButton } from '@/components/markdown/copy-button'
import { ViewToggle } from '@/components/markdown/view-toggle'

const state = vi.hoisted(() => ({ copy: vi.fn(), copied: false }))
vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy: state.copy, copied: state.copied }),
}))

describe('CopyButton', () => {
  it('复制后文案变成已复制，两种状态下宽度约束不变', () => {
    state.copied = false
    const { rerender } = render(<CopyButton text="源码" />)
    const button = screen.getByRole('button', { name: '复制' })
    // 最小宽度固定，复制 / 已复制 切换时按钮不会变宽，旁边控件不会被挤动
    expect(button.className).toContain('min-w-14')
    fireEvent.click(button)
    expect(state.copy).toHaveBeenCalledWith('源码')

    state.copied = true
    rerender(<CopyButton text="源码" />)
    const copied = screen.getByRole('button', { name: '已复制' })
    expect(copied.className).toContain('min-w-14')
    expect(copied.className).toBe(button.className)
  })
})

describe('ViewToggle', () => {
  const options = [
    { value: 'rendered', label: '渲染' },
    { value: 'source', label: '原文' },
  ] as const

  it('渲染互斥的两个选项并回传选中的值', () => {
    const onChange = vi.fn()
    render(<ViewToggle options={options} value="rendered" onChange={onChange} />)
    expect(screen.getByRole('button', { name: '渲染' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: '原文' })).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(screen.getByRole('button', { name: '原文' }))
    expect(onChange).toHaveBeenCalledWith('source')
  })

  it('锁定的选项置灰且点不动', () => {
    const onChange = vi.fn()
    render(
      <ViewToggle
        options={[
          { value: 'review', label: '阅读', disabled: true },
          { value: 'source', label: '原文' },
        ]}
        value="source"
        onChange={onChange}
      />,
    )
    const locked = screen.getByRole('button', { name: '阅读' })
    expect(locked).toBeDisabled()
    fireEvent.click(locked)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('选中的那格靠填充色表达，不额外描边', () => {
    render(<ViewToggle options={options} value="source" onChange={vi.fn()} />)
    const selected = screen.getByRole('button', { name: '原文' })
    expect(selected.className).toContain('bg-[#ebf4ff]')
    expect(selected.className).not.toContain('border')
    const unselected = screen.getByRole('button', { name: '渲染' })
    expect(unselected.className).toContain('bg-background')
  })
})
