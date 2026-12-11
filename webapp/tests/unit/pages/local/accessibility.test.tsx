import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import {
  AccessibilityGuide,
  AccessibilityRow,
  accessibilityInfo,
} from '@/pages/local/accessibility'

describe('无障碍服务状态', () => {
  it('不支持时没有动作', () => {
    expect(accessibilityInfo({ supported: false, enabled: false, connected: false })).toEqual({
      label: '不支持',
      tone: 'idle',
      description: '需要 Android 11 及以上。',
      action: null,
    })
  })

  it('未开启时给去设置', () => {
    const view = accessibilityInfo({ supported: true, enabled: false, connected: false })
    expect(view.label).toBe('未开启')
    expect(view.action).toBe('去设置')
    expect(view.description).toBe('开启后，智能体可以截屏、读取并操作屏幕。')
  })

  it('已开启但没连上时说明重新打开', () => {
    const view = accessibilityInfo({ supported: true, enabled: true, connected: false })
    expect(view.label).toBe('未连接')
    expect(view.action).toBe('去设置')
    expect(view.description).toContain('重新打开')
  })

  it('已开启且连上时给查看设置', () => {
    const view = accessibilityInfo({ supported: true, enabled: true, connected: true })
    expect(view.label).toBe('已开启')
    expect(view.action).toBe('查看设置')
  })
})

describe('无障碍服务行', () => {
  it('点去设置打开详情，不直接跳系统设置', () => {
    const onOpenGuide = vi.fn()
    render(
      <AccessibilityRow
        status={{ supported: true, enabled: false, connected: false }}
        onOpenGuide={onOpenGuide}
      />,
    )
    expect(screen.getByText('无障碍服务')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '去设置' }))
    expect(onOpenGuide).toHaveBeenCalledTimes(1)
  })

  it('旧版原生没有状态时不渲染死入口', () => {
    const { container } = render(<AccessibilityRow status={undefined} onOpenGuide={vi.fn()} />)
    expect(container).toBeEmptyDOMElement()
  })
})

describe('无障碍服务详情', () => {
  it('未开启时给能力和开启步骤', () => {
    render(
      <AccessibilityGuide
        open
        onOpenChange={vi.fn()}
        status={{ supported: true, enabled: false, connected: false }}
        onOpenSettings={vi.fn()}
      />,
    )
    expect(screen.getByText('无障碍服务')).toBeInTheDocument()
    expect(screen.getByText('智能体可以截屏、读取并操作屏幕，不需要每次授权。')).toBeInTheDocument()
    expect(screen.getByText('打开系统的「设置」→「无障碍」。')).toBeInTheDocument()
    expect(screen.getByText(/在「已下载的应用」里点/)).toBeInTheDocument()
    expect(screen.getByText('部分应用和息屏时只能截到黑图，这是系统限制。')).toBeInTheDocument()
  })

  it('已开启时说明怎么关，不给开启步骤', () => {
    render(
      <AccessibilityGuide
        open
        onOpenChange={vi.fn()}
        status={{ supported: true, enabled: true, connected: true }}
        onOpenSettings={vi.fn()}
      />,
    )
    expect(screen.getByText(/已开启。要关闭/)).toBeInTheDocument()
    expect(screen.queryByText('打开系统的「设置」→「无障碍」。')).not.toBeInTheDocument()
  })

  it('详情底部去设置才跳系统设置', () => {
    const onOpenSettings = vi.fn()
    render(
      <AccessibilityGuide
        open
        onOpenChange={vi.fn()}
        status={{ supported: true, enabled: false, connected: false }}
        onOpenSettings={onOpenSettings}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '去设置' }))
    expect(onOpenSettings).toHaveBeenCalledTimes(1)
  })
})
