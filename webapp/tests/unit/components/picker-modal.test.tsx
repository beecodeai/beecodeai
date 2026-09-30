import { render, screen } from '@testing-library/react'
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
