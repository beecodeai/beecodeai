import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { PickerModal } from '@/components/picker-modal'

describe('PickerModal 长名称截断', () => {
  it('label / subtitle 单行截断，badge 保留', () => {
    const label = 'st5-20260930072321392-ac586e7c-computer-very-long-name'
    const subtitle = 'st5-20260930072321392-ac586e7c-provider-very-long-name'
    render(
      <PickerModal
        visible
        title="选择电脑"
        items={[{ id: 1, label, subtitle, badge: '推荐' }]}
        selectedId={null}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    )

    expect(screen.getByText(label)).toHaveClass('text-scroll', 'min-w-0')
    expect(screen.getByText(subtitle)).toHaveClass('truncate')
    expect(screen.getByText('推荐')).toHaveClass('shrink-0')
  })
})

describe('PickerModal 默认高度与内容区', () => {
  const baseProps = {
    visible: true,
    title: '引用凭证',
    items: [{ id: 1, label: 'A' }],
    onSelect: vi.fn(),
    onClose: vi.fn(),
  }

  function sheetElement() {
    return screen.getByRole('dialog').firstElementChild as HTMLElement
  }

  it('容器用共享高度区间 30/70，不写死高度（单 tab / 双 tab）', () => {
    const { unmount } = render(<PickerModal {...baseProps} selectedId={null} />)
    expect(sheetElement()).toHaveClass('min-h-[30vh]', 'max-h-[70vh]')
    expect(Array.from(sheetElement().classList).some((c) => /^h-\[/.test(c))).toBe(false)
    unmount()

    render(
      <PickerModal
        {...baseProps}
        selectedId={null}
        secondaryTab={{ label: '临时', content: <div>临时表单内容</div> }}
      />,
    )
    expect(sheetElement()).toHaveClass('min-h-[30vh]', 'max-h-[70vh]')
    expect(Array.from(sheetElement().classList).some((c) => /^h-\[/.test(c))).toBe(false)
  })

  it('双 tab：两个 panel 同格叠放、非激活 invisible，切 tab 不卸载内容', () => {
    render(
      <PickerModal
        {...baseProps}
        selectedId={null}
        searchable
        primaryTabLabel="凭证"
        secondaryTab={{ label: '临时', content: <div>临时表单内容</div> }}
      />,
    )
    const grid = document.querySelector('.grid.grid-cols-1') as HTMLElement
    const panels = Array.from(grid.children) as HTMLElement[]
    expect(panels).toHaveLength(2)
    for (const panel of panels) expect(panel).toHaveClass('col-start-1', 'row-start-1')
    // 默认主 tab：次 panel 隐藏但保留在 DOM
    expect(panels[0]).not.toHaveClass('invisible')
    expect(panels[1]).toHaveClass('invisible')
    expect(screen.getByText('临时表单内容')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: '临时' }))
    expect(panels[0]).toHaveClass('invisible')
    expect(panels[1]).not.toHaveClass('invisible')
  })

  it('header 渲染在列表滚动区内', () => {
    render(<PickerModal {...baseProps} selectedId={null} header={<div>列表头</div>} />)
    expect(screen.getByText('列表头').closest('.overflow-auto')).not.toBeNull()
  })

  it('多选不传 confirmLabel 时默认「完成 (N 个已选)」', () => {
    render(
      <PickerModal
        {...baseProps}
        items={[{ id: 1, label: 'A' }]}
        mode="multi"
        selectedIds={[1, 2]}
        onToggle={vi.fn()}
      />,
    )
    expect(screen.getByRole('button', { name: '完成 (2 个已选)' })).toBeInTheDocument()
  })
})

describe('PickerModal 归属标签 / 搜索空态', () => {
  it('渲染每行归属标签', () => {
    render(
      <PickerModal
        visible
        title="引用凭证"
        items={[{ id: 1, label: 'A', tag: '个人' }]}
        selectedId={null}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    )
    expect(screen.getByText('个人')).toBeInTheDocument()
  })

  it('搜索无结果用 searchEmptyText，无查询用 emptyText', () => {
    const { rerender } = render(
      <PickerModal
        visible
        title="引用凭证"
        items={[{ id: 1, label: 'Alpha' }]}
        selectedId={null}
        onSelect={vi.fn()}
        onClose={vi.fn()}
        searchable
        searchPlaceholder="搜索凭证"
        searchEmptyText="没有找到匹配的凭证"
        emptyText="暂无可用凭证"
      />,
    )
    fireEvent.change(screen.getByLabelText('搜索凭证'), { target: { value: 'zzz' } })
    expect(screen.getByText('没有找到匹配的凭证')).toBeInTheDocument()

    rerender(
      <PickerModal
        visible
        title="引用凭证"
        items={[]}
        selectedId={null}
        onSelect={vi.fn()}
        onClose={vi.fn()}
        searchable
        searchPlaceholder="搜索凭证"
        searchEmptyText="没有找到匹配的凭证"
        emptyText="暂无可用凭证"
      />,
    )
    fireEvent.change(screen.getByLabelText('搜索凭证'), { target: { value: '' } })
    expect(screen.getByText('暂无可用凭证')).toBeInTheDocument()
  })

  it('搜索匹配 keywords（如 Git 地址 / 本地路径）', () => {
    render(
      <PickerModal
        visible
        title="引用代码库"
        items={[{ id: 1, label: 'alpha', keywords: ['github.com/g/alpha'] }]}
        selectedId={null}
        onSelect={vi.fn()}
        onClose={vi.fn()}
        searchable
        searchPlaceholder="搜索代码库"
      />,
    )
    fireEvent.change(screen.getByLabelText('搜索代码库'), {
      target: { value: 'github.com/g/alpha' },
    })
    expect(screen.getByText('alpha')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('搜索代码库'), { target: { value: 'zzz' } })
    expect(screen.queryByText('alpha')).not.toBeInTheDocument()
  })
})
