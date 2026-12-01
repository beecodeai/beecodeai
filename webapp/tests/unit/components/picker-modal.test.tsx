import { fireEvent, render, screen, within } from '@testing-library/react'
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

  // 手机端外壳改为共享 DrawerContent 后，role="dialog" 就是面板本身。
  function sheetElement() {
    return screen.getByRole('dialog') as HTMLElement
  }

  it('容器用共享高度区间 33/70，不写死高度（单 tab / 双 tab）', () => {
    const { unmount } = render(<PickerModal {...baseProps} selectedId={null} />)
    expect(sheetElement()).toHaveClass('min-h-[33vh]', 'max-h-[70vh]')
    expect(Array.from(sheetElement().classList).some((c) => /^h-\[/.test(c))).toBe(false)
    unmount()

    render(
      <PickerModal
        {...baseProps}
        selectedId={null}
        secondaryTab={{ label: '临时', content: <div>临时表单内容</div> }}
      />,
    )
    expect(sheetElement()).toHaveClass('min-h-[33vh]', 'max-h-[70vh]')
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

  it('弹层有可访问名称，且不触发 Radix 的 Title / Description 告警', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    render(<PickerModal {...baseProps} selectedId={null} />)

    const dialog = sheetElement()
    expect(dialog.getAttribute('aria-labelledby')).toBeTruthy()
    expect(document.getElementById(dialog.getAttribute('aria-labelledby')!)).toHaveTextContent(
      '引用凭证',
    )
    expect(error.mock.calls.map((call) => String(call[0])).join('\n')).not.toContain(
      'DialogTitleWarning',
    )
    expect(warn.mock.calls.map((call) => String(call[0])).join('\n')).not.toContain(
      'DialogDescriptionWarning',
    )
    error.mockRestore()
    warn.mockRestore()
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

describe('PickerModal 分组 / 折叠', () => {
  const groups = [
    {
      key: 'team:1',
      title: '当前团队 · beecodeai',
      defaultExpanded: true,
      items: [
        { id: 1, label: 'A1' },
        { id: 2, label: 'A2' },
      ],
    },
    {
      key: 'personal',
      title: '个人凭证',
      defaultExpanded: true,
      items: [{ id: 3, label: 'P1' }],
    },
    {
      key: 'team:2',
      title: '安捷物流',
      defaultExpanded: false,
      items: [{ id: 4, label: 'B1' }],
    },
    {
      key: 'team:3',
      title: '空团队',
      defaultExpanded: true,
      items: [],
    },
  ]

  function groupedPicker(overrides: Record<string, unknown> = {}) {
    return (
      <PickerModal
        visible
        title="引用凭证"
        groups={groups}
        onSelect={vi.fn()}
        onClose={vi.fn()}
        searchable
        searchPlaceholder="搜索凭证"
        searchEmptyText="没有找到匹配的凭证"
        emptyText="暂无可用凭证"
        {...overrides}
      />
    )
  }

  it('默认展开当前团队和个人，其他团队收起；空组标题不显示', () => {
    render(groupedPicker())
    expect(screen.getByText('A1')).toBeInTheDocument()
    expect(screen.getByText('P1')).toBeInTheDocument()
    expect(screen.queryByText('B1')).not.toBeInTheDocument()
    expect(screen.queryByText('空团队')).not.toBeInTheDocument()

    const currentHeader = screen.getByText('当前团队 · beecodeai').closest('button')
    expect(currentHeader).toHaveAttribute('aria-expanded', 'true')
    expect(within(currentHeader as HTMLElement).getByText('2 个')).toBeInTheDocument()

    const otherHeader = screen.getByText('安捷物流').closest('button')
    expect(otherHeader).toHaveAttribute('aria-expanded', 'false')
    expect(within(otherHeader as HTMLElement).getByText('1 个')).toBeInTheDocument()
  })

  it('每组独立折叠；标题整行可点，数量与箭头始终在场', () => {
    render(groupedPicker())
    fireEvent.click(screen.getByText('当前团队 · beecodeai'))
    expect(screen.queryByText('A1')).not.toBeInTheDocument()
    expect(screen.getByText('P1')).toBeInTheDocument()
    expect(screen.getByText('当前团队 · beecodeai').closest('button')).toHaveAttribute(
      'aria-expanded',
      'false',
    )

    fireEvent.click(screen.getByText('安捷物流'))
    expect(screen.getByText('B1')).toBeInTheDocument()
    expect(screen.getByText('安捷物流').closest('button')).toHaveAttribute('aria-expanded', 'true')
  })

  it('搜索只留有命中的组，标题静态无箭头；清空回默认（不恢复手工折叠）', () => {
    render(groupedPicker())
    fireEvent.click(screen.getByText('当前团队 · beecodeai'))
    fireEvent.change(screen.getByLabelText('搜索凭证'), { target: { value: '安捷' } })

    expect(screen.getByText('B1')).toBeInTheDocument()
    expect(screen.queryByText('A1')).not.toBeInTheDocument()
    expect(screen.getByText('安捷物流').closest('button')).toBeNull()
    expect(screen.getByText('1 个匹配')).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('清空搜索'))
    expect(screen.getByText('A1')).toBeInTheDocument()
    expect(screen.getByText('P1')).toBeInTheDocument()
    expect(screen.queryByText('B1')).not.toBeInTheDocument()
    expect(screen.getByText('当前团队 · beecodeai').closest('button')).toHaveAttribute(
      'aria-expanded',
      'true',
    )
  })

  it('删空搜索同样回默认；组标题也参与搜索', () => {
    render(groupedPicker())
    fireEvent.click(screen.getByText('当前团队 · beecodeai'))
    const input = screen.getByLabelText('搜索凭证')
    fireEvent.change(input, { target: { value: '个人' } })
    expect(screen.getByText('P1')).toBeInTheDocument()
    expect(screen.queryByText('A1')).not.toBeInTheDocument()
    fireEvent.change(input, { target: { value: '' } })
    expect(screen.getByText('A1')).toBeInTheDocument()
    expect(screen.getByText('当前团队 · beecodeai').closest('button')).toHaveAttribute(
      'aria-expanded',
      'true',
    )
  })

  it('重新打开重置为默认展开', () => {
    const { rerender } = render(groupedPicker())
    fireEvent.click(screen.getByText('当前团队 · beecodeai'))
    expect(screen.queryByText('A1')).not.toBeInTheDocument()

    rerender(groupedPicker({ visible: false }))
    rerender(groupedPicker({ visible: true }))
    expect(screen.getByText('A1')).toBeInTheDocument()
    expect(screen.getByText('当前团队 · beecodeai').closest('button')).toHaveAttribute(
      'aria-expanded',
      'true',
    )
  })

  it('readable 禁用行不整行降透明，用 #999 文本和当前任务说明', () => {
    render(
      groupedPicker({
        disabledTone: 'readable',
        groups: [
          {
            key: 'team:1',
            title: '当前团队 · beecodeai',
            defaultExpanded: true,
            items: [{ id: 1, label: 'A1', disabled: true, disabledDescription: '当前任务' }],
          },
        ],
      }),
    )
    // 禁用项是静态行：不再渲染成按钮，避免「看着能点」或焦点停在点不动的控件上。
    expect(screen.getByText('A1').closest('button')).toBeNull()
    const row = screen.getByText('A1').closest('[data-picker-disabled]') as HTMLElement
    expect(row).toHaveAttribute('aria-disabled', 'true')
    expect(row.className).not.toContain('opacity-40')
    expect(screen.getByText('A1')).toHaveClass('text-[#999]')
    expect(screen.getByText('当前任务')).toHaveClass('text-muted-foreground')
  })

  it('默认禁用样式保持整行降透明', () => {
    render(
      groupedPicker({
        groups: [
          {
            key: 'team:1',
            title: '当前团队 · beecodeai',
            defaultExpanded: true,
            items: [{ id: 1, label: 'A1', disabled: true }],
          },
        ],
      }),
    )
    expect(
      (screen.getByText('A1').closest('[data-picker-disabled]') as HTMLElement).className,
    ).toContain('opacity-40')
  })
})
describe('PickerModal 自定义内容', () => {
  it('只给外壳：保留标题、渲染自定义内容，不渲染搜索框 / 列表 / 多选底栏', () => {
    render(
      <PickerModal
        visible
        title="@ 团队成员"
        description="选择要引用的成员"
        content={<div data-testid="custom-body">自定义成员列表</div>}
        onClose={vi.fn()}
      />,
    )

    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.getByText('@ 团队成员')).toBeInTheDocument()
    expect(screen.getByText('选择要引用的成员')).toBeInTheDocument()
    expect(screen.getByTestId('custom-body')).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('button', { name: /完成 \(/ })).toBeNull()
  })
})

describe('PickerModal titleHidden（tabs 即头部）', () => {
  it('手机：标题只留给屏幕阅读器，不再渲染 50px 可见标题块', () => {
    render(
      <PickerModal
        visible
        title="@ 团队成员"
        titleHidden
        content={<div data-testid="custom-body">自定义成员列表</div>}
        onClose={vi.fn()}
      />,
    )

    // 标题仍在（弹层有可访问名称），但整块被 sr-only 收起，没有 px-4 py-3 的标题块。
    expect(screen.getByText('@ 团队成员').closest('.sr-only')).not.toBeNull()
    expect(document.querySelector('.shrink-0.px-4.py-3')).toBeNull()
    expect(screen.getByTestId('custom-body')).toBeInTheDocument()
  })

  it('不传 titleHidden 时标题照常可见（用户名片这类选择器不受影响）', () => {
    render(<PickerModal visible title="张三" content={<div>名片内容</div>} onClose={vi.fn()} />)

    expect(screen.getByText('张三').closest('.sr-only')).toBeNull()
    expect(document.querySelector('.shrink-0.px-4.py-3')).not.toBeNull()
  })
})
