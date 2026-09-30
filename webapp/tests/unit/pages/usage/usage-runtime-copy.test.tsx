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

function readUsageSource(relativePath: string): string {
  return readFileSync(resolve(process.cwd(), relativePath), 'utf8')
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
      'qwencode',
      'kimicode',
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
      'Pi Coding Agent',
      'Qwen Code',
      'Kimi Code',
      'DeepSeek Harness',
    ]) {
      expect(screen.getByText(name)).toBeInTheDocument()
    }
  })

  it('uses generic page copy and static update time instead of limiting reports to Claude and Codex', () => {
    const header = readUsageSource('src/pages/usage/components/UsageHeader.tsx')
    const meta = readUsageSource('src/pages/usage/components/UsageMeta.tsx')
    const page = readUsageSource('src/pages/usage/index.tsx')

    expect(header).not.toContain('读取所选电脑的 Runtime 用量日志')
    expect(header).not.toContain('北京时间')
    expect(header).not.toContain('用量提取')
    // 刷新时间改为静态绝对时间，不再每秒重算
    expect(`${header}\n${meta}`).not.toContain('formatRelativeTime')
    expect(header).not.toContain('setInterval')
    expect(meta).toContain('formatTime(report.generatedAt)')
    // Runtime 卡片不再有分区标题，并且模型用量走全局排序
    expect(page).not.toContain('各 Runtime 用量')
    expect(page).toContain('sortUsageSources')
    expect(page).toContain('combineUsageModels')
    expect(`${header}\n${meta}\n${page}`).not.toContain('Claude 与 Codex')
    expect(page).not.toContain('Claude + Codex')
  })
})
