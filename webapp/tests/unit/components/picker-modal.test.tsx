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
        title="选择 Computer"
        items={[{ id: 1, label, subtitle, badge: '推荐' }]}
        selectedId={null}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    )

    expect(screen.getByText(label)).toHaveClass('truncate', 'min-w-0')
    expect(screen.getByText(subtitle)).toHaveClass('truncate')
    expect(screen.getByText('推荐')).toHaveClass('shrink-0')
  })
})

describe('PickerModal 双 tab / 归属标签 / 搜索空态', () => {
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

  it('双 tab：默认列表，切「临时」显示自定义内容', () => {
    render(
      <PickerModal
        visible
        title="引用凭证"
        items={[{ id: 1, label: 'A' }]}
        selectedId={null}
        onSelect={vi.fn()}
        onClose={vi.fn()}
        primaryTabLabel="凭证"
        secondaryTab={{ label: '临时', content: <div>临时表单内容</div> }}
        searchable
      />,
    )
    expect(screen.getByRole('tab', { name: '凭证' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('A')).toBeInTheDocument()
    // 双面板常驻、用 hidden 切换（切走再切回不丢表单输入）
    expect(screen.getByText('临时表单内容').parentElement).toHaveClass('hidden')

    fireEvent.click(screen.getByRole('tab', { name: '临时' }))
    expect(screen.getByRole('tab', { name: '临时' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('临时表单内容').parentElement).not.toHaveClass('hidden')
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
})
