import { fireEvent, render, screen, within } from '@testing-library/react'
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

  it('512 对话框：双 tab 渲染次要内容，切 tab 时主面板（含搜索框）随之隐藏', () => {
    render(
      <PickerModal
        visible
        title="引用凭证"
        items={[{ id: 1, label: '凭证 A' }]}
        searchable
        primaryTabLabel="凭证"
        secondaryTab={{ label: '临时', content: <div>临时表单内容</div> }}
        desktopDialog
        onClose={vi.fn()}
      />,
    )

    const dialog = screen.getByRole('dialog')
    const search = within(dialog).getByRole('textbox')
    const temp = within(dialog).getByText('临时表单内容')
    const primaryItem = within(dialog).getByText('凭证 A')
    // 默认主 tab：临时 panel 在 DOM 里但不可见（invisible，保留布局高度）
    expect(search.closest('.invisible')).toBeNull()
    expect(primaryItem.closest('.invisible')).toBeNull()
    expect(temp.closest('.invisible')).not.toBeNull()

    fireEvent.click(within(dialog).getByRole('tab', { name: '临时' }))
    expect(search.closest('.invisible')).not.toBeNull()
    expect(primaryItem.closest('.invisible')).not.toBeNull()
    expect(temp.closest('.invisible')).toBeNull()

    fireEvent.click(within(dialog).getByRole('tab', { name: '凭证' }))
    expect(search.closest('.invisible')).toBeNull()
    expect(temp.closest('.invisible')).not.toBeNull()
  })

  it('锚定浮层：双 tab 同样切换次要内容', () => {
    const anchor = document.createElement('button')
    document.body.appendChild(anchor)
    render(
      <PickerModal
        visible
        title="引用凭证"
        items={[{ id: 1, label: '凭证 A' }]}
        searchable
        primaryTabLabel="凭证"
        secondaryTab={{ label: '临时', content: <div>临时表单内容</div> }}
        anchorRef={{ current: anchor }}
        onClose={vi.fn()}
      />,
    )

    const search = screen.getByRole('textbox')
    const temp = screen.getByText('临时表单内容')
    expect(temp.closest('.invisible')).not.toBeNull()

    fireEvent.click(screen.getByRole('tab', { name: '临时' }))
    expect(search.closest('.invisible')).not.toBeNull()
    expect(temp.closest('.invisible')).toBeNull()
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
