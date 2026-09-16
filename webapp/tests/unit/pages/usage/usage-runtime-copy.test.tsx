import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { UsageSourceReport } from '@/lib/sdk/modules/usage'
import { SourceOverview } from '@/pages/usage/components/SourceOverview'

const EMPTY_USAGE = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  totalTokens: 0,
  cacheHitRate: null,
}

describe('用量页 Runtime 文案', () => {
  afterEach(() => cleanup())

  it('renders every supported BeeCodeAI Runtime name', () => {
    const sources: UsageSourceReport[] = [
      'claude',
      'codex',
      'opencode',
      'goose',
      'pi',
      'qwen',
      'kimi',
      'deepseekharness',
    ].map((source) => ({
      source: source as UsageSourceReport['source'],
      status: 'ok',
      totals: EMPTY_USAGE,
      daily: [],
      models: [],
    }))

    render(<SourceOverview sources={sources} />)

    for (const name of [
      'Claude Code',
      'Codex',
      'OpenCode',
      'Goose',
      'Pi',
      'Qwen Code',
      'Kimi Code',
      'DeepSeek Harness',
    ]) {
      expect(screen.getByText(name)).toBeInTheDocument()
    }
  })

  it('uses generic page copy instead of limiting reports to Claude and Codex', () => {
    const header = readFileSync(
      resolve(process.cwd(), 'src/pages/usage/components/UsageHeader.tsx'),
      'utf8',
    )
    const page = readFileSync(resolve(process.cwd(), 'src/pages/usage/index.tsx'), 'utf8')

    expect(header).not.toContain('读取所选电脑的 Runtime 用量日志')
    expect(header).not.toContain('北京时间')
    expect(header).not.toContain('用量提取')
    expect(header).toContain('formatRelativeTime(report.generatedAt, now)')
    expect(page).toContain('title="各 Runtime 用量"')
    expect(page).not.toContain('formatGeneratedAt')
    expect(`${header}\n${page}`).not.toContain('Claude 与 Codex')
    expect(page).not.toContain('Claude + Codex')
  })
})
