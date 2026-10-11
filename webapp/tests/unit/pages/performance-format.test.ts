import { describe, expect, it } from 'vitest'
import {
  cacheHitRate,
  formatBytes,
  formatPercent,
  formatTokens,
  OUTCOME_LABELS,
  outcomeLabel,
} from '@/pages/performance/format'

describe('performance format', () => {
  it('支持 B 级 tokens 与 GB 级字节', () => {
    expect(formatTokens(1_050_000_000)).toBe('1.05B')
    expect(formatTokens(1_850_000)).toBe('1.85M')
    expect(formatTokens(null)).toBe('—')
    expect(formatBytes(2.3 * 1024 * 1024 * 1024)).toBe('2.3 GB')
    expect(formatBytes(300)).toBe('300 B')
    expect(formatBytes(null)).toBe('—')
  })

  it('缓存命中率 = 缓存读 ÷ 输入，输入为 0 时返回 null', () => {
    expect(cacheHitRate(400, 1000)).toBeCloseTo(0.4)
    expect(cacheHitRate(0, 1000)).toBeNull()
    expect(cacheHitRate(400, 0)).toBeNull()
    expect(cacheHitRate(null, 1000)).toBeNull()
  })

  it('客户端中断有独立文案，且与成功率口径一致', () => {
    expect(OUTCOME_LABELS.cancelled).toBe('客户端中断')
    expect(formatPercent(0.997)).toBe('99.7%')
  })

  it('内容安全拦截有独立文案，未知 outcome 兜底显示原值', () => {
    expect(outcomeLabel('contentFilter')).toBe('内容安全拦截')
    expect(outcomeLabel('futureOutcome')).toBe('futureOutcome')
  })
})
