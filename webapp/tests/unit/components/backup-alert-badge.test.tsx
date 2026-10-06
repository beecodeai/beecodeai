import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { BackupAlertBadge } from '@/components/backup-alert-badge'

describe('BackupAlertBadge', () => {
  it('renders nothing when there is no active alert', () => {
    const { container } = render(<BackupAlertBadge alert={null} onClick={() => {}} />)
    expect(container).toBeEmptyDOMElement()
    const inactive = render(
      <BackupAlertBadge
        alert={{ active: false, reason: null, text: null, happenedAt: null, everSucceeded: true }}
        onClick={() => {}}
      />,
    )
    expect(inactive.container).toBeEmptyDOMElement()
  })

  it('renders a failure badge with the server text and fires click', () => {
    const onClick = vi.fn()
    render(
      <BackupAlertBadge
        alert={{
          active: true,
          reason: 'failure',
          text: '备份失败：数据库导出失败',
          happenedAt: null,
          everSucceeded: false,
        }}
        onClick={onClick}
      />,
    )
    const button = screen.getByRole('button', { name: '备份失败：数据库导出失败' })
    expect(button).toBeInTheDocument()
    fireEvent.click(button)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('renders a not_run badge', () => {
    render(
      <BackupAlertBadge
        alert={{
          active: true,
          reason: 'not_run',
          text: '超过 24 小时没有成功备份',
          happenedAt: null,
          everSucceeded: true,
        }}
        onClick={() => {}}
      />,
    )
    expect(
      screen.getByRole('button', { name: '超过 24 小时没有成功备份' }),
    ).toBeInTheDocument()
  })
})
