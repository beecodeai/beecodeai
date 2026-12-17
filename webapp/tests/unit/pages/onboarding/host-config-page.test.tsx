import { render, screen } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { HostConfigPage, HostStartingPage } from '@/pages/onboarding/host-config-page'

function renderPage(overrides: Partial<ComponentProps<typeof HostConfigPage>> = {}) {
  return render(
    <HostConfigPage
      tab="deepseek"
      protocol="anthropic.messages"
      apiKey="sk-test"
      anthropicUrl=""
      openaiUrl=""
      geminiUrl=""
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
      onGeminiUrl={vi.fn()}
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
    expect(screen.queryByText('本机服务接入中…')).toBeNull()
  })

  it('只有连接中时显示连接态与重试', () => {
    renderPage({ connecting: true })
    expect(screen.getByText('本机服务接入中…')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
  })

  it('切到 Google Gemini 时显示 Gemini API 地址', () => {
    renderPage({
      tab: 'other',
      protocol: 'google.generative-ai',
      geminiUrl: 'https://gemini.example.test',
    })
    expect((screen.getByLabelText('Gemini API 地址') as HTMLInputElement).value).toBe(
      'https://gemini.example.test',
    )
  })
})
describe('HostStartingPage', () => {
  function renderStarting(overrides: Partial<ComponentProps<typeof HostStartingPage>> = {}) {
    return render(
      <HostStartingPage
        phase="idle"
        failure=""
        unavailable={false}
        loading={false}
        offline={false}
        onRetry={vi.fn()}
        {...overrides}
      />,
    )
  }

  it('正在检测接入器时显示加载反馈，不显示任何错误', () => {
    renderStarting({ loading: true })
    expect(screen.getByText('正在检测接入器…')).toBeInTheDocument()
    expect(screen.queryByText('接入器还没连上服务器')).toBeNull()
    expect(screen.queryByRole('button', { name: '重新检测' })).toBeNull()
  })

  it('宽限过后显示中性离线态与重新检测', () => {
    renderStarting({ offline: true })
    expect(screen.getByText('接入器还没连上服务器')).toBeInTheDocument()
    expect(screen.getByText('去「我的 → 本机」查看接入器状态')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新检测' })).toBeInTheDocument()
    expect(screen.queryByText('内置模型暂时不可用')).toBeNull()
  })

  it('内置模型不可用时保持原有文案与提示', () => {
    renderStarting({ unavailable: true })
    expect(screen.getByText('内置模型暂时不可用')).toBeInTheDocument()
    expect(screen.getByText('请稍后重试，或去「我的 → 本机」查看运行状态')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新检测' })).toBeInTheDocument()
  })
})
