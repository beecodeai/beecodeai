import { render, screen } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { HostConfigPage } from '@/pages/onboarding/host-config-page'

function renderPage(overrides: Partial<ComponentProps<typeof HostConfigPage>> = {}) {
  return render(
    <HostConfigPage
      tab="deepseek"
      protocol="anthropic.messages"
      apiKey="sk-test"
      anthropicUrl=""
      openaiUrl=""
      modelId="deepseek-chat"
      phase="idle"
      failure=""
      connecting={false}
      canStart
      onRetry={vi.fn()}
      onTab={vi.fn()}
      onProtocol={vi.fn()}
      onApiKey={vi.fn()}
      onAnthropicUrl={vi.fn()}
      onOpenaiUrl={vi.fn()}
      onModelId={vi.fn()}
      onStart={vi.fn()}
      {...overrides}
    />,
  )
}

describe('HostConfigPage', () => {
  it('错误优先于连接中：非离线错误显示红字而不是「连接中」', () => {
    renderPage({ failure: 'API Key 无效', connecting: true })
    expect(screen.getByText('API Key 无效')).toBeInTheDocument()
    expect(screen.queryByText('本机服务连接中…')).toBeNull()
  })

  it('只有连接中时显示连接态与重试', () => {
    renderPage({ connecting: true })
    expect(screen.getByText('本机服务连接中…')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
  })
})
