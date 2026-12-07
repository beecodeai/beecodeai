import { describe, expect, it } from 'vitest'
import {
  formatBytes,
  formatMsCompactRange,
  formatPercent,
  formatTokens,
  OUTCOME_LABELS,
  outcomeLabel,
} from '@/pages/performance/format'

describe('performance format', () => {
  it('支持 B 级 tokens 与 GiB 级字节', () => {
    expect(formatTokens(1_050_000_000)).toBe('1.05B')
    expect(formatTokens(1_850_000)).toBe('1.85M')
    expect(formatTokens(null)).toBe('—')
    expect(formatBytes(2.3 * 1024 * 1024 * 1024)).toBe('2.3 GiB')
    expect(formatBytes(300)).toBe('300 B')
    expect(formatBytes(null)).toBe('—')
  })

  it('P50–P95 同单位时只在末尾保留一次单位', () => {
    expect(formatMsCompactRange({ p50: 381, p95: 381 })).toBe('381 - 381ms')
    expect(formatMsCompactRange({ p50: 19_500, p95: 19_500 })).toBe('19.5 - 19.5s')
    expect(formatMsCompactRange({ p50: 381, p95: 1_400 })).toBe('381ms - 1.4s')
    expect(formatMsCompactRange({ p50: null, p95: 1_400 })).toBe('—')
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
