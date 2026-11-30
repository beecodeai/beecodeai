import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

/**
 * 桌面外壳：有锚点 → 贴触发元素的浮层；无锚点 → 512 居中对话框。
 * jsdom 默认 useIsDesktop=false（手机面板），这里单独锁定桌面分支。
 */
vi.mock('@/hooks/use-media-query', () => ({
  useIsDesktop: () => true,
}))

import { PickerModal } from '@/components/picker-modal'

describe('PickerModal 桌面外壳（自定义内容）', () => {
  it('有锚点：渲染浮层 + 自定义内容，不渲染内置搜索框', () => {
    const anchor = document.createElement('button')
    document.body.appendChild(anchor)
    render(
      <PickerModal
        visible
        title="@ 团队成员"
        content={<div data-testid="custom-body">成员列表</div>}
        anchorRef={{ current: anchor }}
        onClose={vi.fn()}
      />,
    )

    expect(screen.getByText('@ 团队成员')).toBeInTheDocument()
    expect(screen.getByTestId('custom-body')).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
    anchor.remove()
  })

  it('富选择器（desktopDialog）即使有锚点也走对话框，不贴触发器展开', () => {
    const anchor = document.createElement('button')
    document.body.appendChild(anchor)
    render(
      <PickerModal
        visible
        title="引用凭证"
        content={<div data-testid="custom-body">凭证列表</div>}
        anchorRef={{ current: anchor }}
        desktopDialog
        onClose={vi.fn()}
      />,
    )

    // 对话框形态有标题栏和 512 宽度；浮层形态没有 role=dialog。
    expect(screen.getByRole('dialog')).toHaveClass('max-w-lg')
    expect(screen.getByTestId('custom-body')).toBeInTheDocument()
    anchor.remove()
  })

  it('无锚点：渲染 512 居中对话框，标题与自定义内容都在', () => {
    render(
      <PickerModal
        visible
        title="选择模型"
        description="选择这次对话使用的模型"
        content={<div data-testid="custom-body">模型列表</div>}
        onClose={vi.fn()}
      />,
    )

    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveClass('max-w-lg')
    expect(screen.getByText('选择模型')).toBeInTheDocument()
    expect(screen.getByTestId('custom-body')).toBeInTheDocument()
  })
})
