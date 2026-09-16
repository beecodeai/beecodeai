import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { DailyTrend } from '@/pages/usage/components/DailyTrend'
import { ModelUsage } from '@/pages/usage/components/ModelUsage'

const base = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  cacheHitRate: null as number | null,
}

describe('每日趋势', () => {
  afterEach(() => cleanup())

  it('renders days chronologically, marks today inline and uses no legend', () => {
    render(
      <DailyTrend
        until="2026-09-17"
        daily={[
          { date: '2026-09-17', ...base, totalTokens: 20, cacheHitRate: 0.9 },
          { date: '2026-09-15', ...base, totalTokens: 10, cacheHitRate: 0.5 },
        ]}
      />,
    )

    expect(screen.getAllByText(/^09-(15|17)$/).map((node) => node.textContent)).toEqual([
      '09-15',
      '09-17',
    ])
    expect(screen.getByText(/今日统计中/)).toBeInTheDocument()
    // 不再使用颜色图例
    expect(screen.queryByText('每日总 Token')).not.toBeInTheDocument()
  })
})

describe('模型用量', () => {
  afterEach(() => cleanup())

  it('renders models in the given global order with source labels', () => {
    render(
      <ModelUsage
        models={[
          { model: 'gpt-5.6-sol', source: 'codex', ...base, totalTokens: 233, cacheHitRate: 0.9 },
          {
            model: 'mimo-v2.5-pro',
            source: 'claude',
            ...base,
            totalTokens: 1,
            cacheHitRate: 0.5,
          },
        ]}
      />,
    )

    expect(screen.getAllByText(/gpt-5.6-sol|mimo-v2.5-pro/)[0]?.textContent).toBe('gpt-5.6-sol')
    expect(screen.getByText('Codex')).toBeInTheDocument()
    expect(screen.getByText('Claude Code')).toBeInTheDocument()
  })
})
