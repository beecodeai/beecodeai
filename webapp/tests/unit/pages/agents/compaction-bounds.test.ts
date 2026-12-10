import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ContextCompactionCapability } from '@/lib/schemas/runtime-api'
import {
  formatCompactionSummary,
  normalizeCompactionPercent,
  resolveCompactionBounds,
} from '@/pages/agents/form-compaction'

const cap = (
  overrides: Partial<Extract<ContextCompactionCapability, { supported: true }>> = {},
): Extract<ContextCompactionCapability, { supported: true }> => ({
  supported: true,
  defaultPercent: 80,
  minPercent: 30,
  maxPercent: 90,
  maxEffectivePercent: 90,
  maxEffectiveReserveTokens: 33_000,
  effectiveWindowLimitTokens: null,
  maxPercentWithoutWindow: 80,
  requiresContextWindow: false,
  ...overrides,
})

describe('Agent compaction bounds', () => {
  it('copy normalization: 20/95 -> null, 90 -> 70, 50 stays 50', () => {
    const codebuddy = {
      min: 35,
      max: 70,
      defaultValue: 70,
      effectiveWindow: 200_000,
    }
    expect(normalizeCompactionPercent(20, codebuddy)).toBeNull()
    expect(normalizeCompactionPercent(95, codebuddy)).toBeNull()
    expect(normalizeCompactionPercent(90, codebuddy)).toBe(70)
    expect(normalizeCompactionPercent(50, codebuddy)).toBe(50)
  })

  it('Claude 200K: 34–83, effective 193K, 80% triggers at 160K', () => {
    const bounds = resolveCompactionBounds('claude', cap(), 200_000)
    expect(bounds).toMatchObject({ min: 34, max: 83, defaultValue: 80, effectiveWindow: 193_000 })
    expect(formatCompactionSummary('claude', 200_000, 80, 193_000)).toBe(
      '上下文窗口 200K，约 160K 时自动压缩',
    )
  })

  it('Claude 2M: model window 2M, 80% triggers at 1.6M', () => {
    const bounds = resolveCompactionBounds('claude', cap(), 2_000_000)
    expect(bounds).toMatchObject({ effectiveWindow: 1_000_000, defaultValue: 80 })
    expect(formatCompactionSummary('claude', 2_000_000, 80, 1_000_000)).toContain('1.6M')
  })

  it('Claude 80K: no valid range, hide threshold', () => {
    expect(resolveCompactionBounds('claude', cap(), 80_000)).toBeNull()
    expect(resolveCompactionBounds('claude', cap(), 64_000)).toBeNull()
  })

  it('CodeBuddy 80K: no valid range; 2M uses 1M effective window', () => {
    const codebuddy = cap({
      defaultPercent: 70,
      maxPercent: 70,
      maxEffectivePercent: 70,
      maxEffectiveReserveTokens: null,
      maxPercentWithoutWindow: 70,
    })
    expect(resolveCompactionBounds('codebuddy', codebuddy, 80_000)).toBeNull()
    const twoM = resolveCompactionBounds('codebuddy', codebuddy, 2_000_000)
    expect(twoM).toMatchObject({ min: 30, max: 70, defaultValue: 70, effectiveWindow: 1_000_000 })
    expect(formatCompactionSummary('codebuddy', 2_000_000, 70, 1_000_000)).toContain('700K')
  })

  it('drawer copy contains no implementation instructions', () => {
    for (const path of [
      'src/pages/agents/form-model-fields.tsx',
      'src/pages/agents/form-compaction.ts',
    ]) {
      const source = readFileSync(resolve(process.cwd(), path), 'utf8')
      expect(source, path).not.toContain('确认只更新表单')
      expect(source, path).not.toContain('保存落库')
      expect(source, path).not.toContain('有效窗口')
      expect(source, path).not.toContain('buffer')
    }
  })

  it('Goose 1M uses 225K effective window', () => {
    const goose = cap({
      effectiveWindowLimitTokens: 225_000,
      requiresContextWindow: true,
      maxPercentWithoutWindow: null,
    })
    const bounds = resolveCompactionBounds('goose', goose, 1_000_000)
    expect(bounds).toMatchObject({ effectiveWindow: 225_000, defaultValue: 80 })
    expect(formatCompactionSummary('goose', 1_000_000, 80, 225_000)).toBe(
      '上下文窗口 225K，约 180K 时自动压缩',
    )
  })
})
