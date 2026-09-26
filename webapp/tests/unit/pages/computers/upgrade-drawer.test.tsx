/**
 * 升级 Drawer 单测：默认/选择版本、进行中、完成、失败与离线提示。
 */

import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { UpgradeDrawer } from '@/pages/computers/upgrade-drawer'

const OLDEST = '20260816051455-cccccccccccc'
const OLD = '20260816051456-aaaaaaaaaaaa'
const NEW = '20260816051457-bbbbbbbbbbbb'

function renderDrawer(overrides: Partial<React.ComponentProps<typeof UpgradeDrawer>> = {}) {
  const props = {
    open: true,
    onOpenChange: vi.fn(),
    installedBuildId: OLD,
    latestBuildId: NEW,
    versions: [NEW, OLD, OLDEST],
    online: true,
    upgrade: { phase: 'idle' as const, target: null, message: null },
    onStart: vi.fn(),
    onReset: vi.fn(),
    ...overrides,
  }
  render(<UpgradeDrawer {...props} />)
  return props
}

describe('UpgradeDrawer', () => {
  it('defaults to the latest version and starts the upgrade', () => {
    const props = renderDrawer()

    const selector = screen.getByRole('button', { name: '选择版本' })
    expect(selector).toHaveTextContent(NEW)
    expect(selector).toHaveTextContent('最新')

    fireEvent.click(screen.getByRole('button', { name: '升级' }))
    expect(props.onStart).toHaveBeenCalledWith(NEW)
  })

  it('lets the user pick an older version and labels it as a downgrade', () => {
    renderDrawer()

    fireEvent.click(screen.getByRole('button', { name: '选择版本' }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(OLDEST) }))
    expect(screen.getByRole('button', { name: '降级' })).toBeInTheDocument()
  })

  it('warns that an offline computer will run the command after it is online', () => {
    renderDrawer({ online: false })
    expect(screen.getByText('电脑离线，指令会在它上线后自动执行')).toBeInTheDocument()
  })

  it('shows the leave-the-page copy while processing', () => {
    renderDrawer({ upgrade: { phase: 'pending', target: NEW, message: null } })

    expect(screen.getByText('正在升级')).toBeInTheDocument()
    expect(screen.getByText('正在处理，可以离开此页面')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '知道了' })).toBeInTheDocument()
  })

  it('shows the completed result', () => {
    renderDrawer({ upgrade: { phase: 'done', target: NEW, message: null } })

    expect(screen.getByText('升级完成')).toBeInTheDocument()
    expect(screen.getByText(`已升级到 ${NEW}`)).toBeInTheDocument()
  })

  it('shows the failure reason and lets the user retry', () => {
    const props = renderDrawer({
      upgrade: { phase: 'failed', target: NEW, message: '请确认电脑在线后重试' },
    })

    expect(screen.getByText('升级失败，请重试')).toBeInTheDocument()
    expect(screen.getByText('请确认电脑在线后重试')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(props.onStart).toHaveBeenCalledWith(NEW)
  })

  it('shows an explicit timeout state', () => {
    renderDrawer({
      upgrade: { phase: 'timeout', target: NEW, message: '升级超时，请稍后刷新查看' },
    })

    expect(screen.getAllByText('升级超时').length).toBeGreaterThan(0)
    expect(screen.getByText('升级超时，请稍后刷新查看')).toBeInTheDocument()
  })
})
