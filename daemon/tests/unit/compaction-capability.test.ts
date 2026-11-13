import { describe, expect, it } from 'vitest'
import {
  resolveClaudeAutoCompactWindow,
  resolveCodeBuddyAutoCompactWindow,
  resolveContextCompactionPercent,
  resolveCustomMaxPercent,
  resolveCustomMinPercent,
} from '../../src/runtime/compaction-capability'

describe('context compaction capability', () => {
  it('uses the daemon defaults when unset', () => {
    expect(resolveContextCompactionPercent('deepseekharness', null, null)).toBe(60)
    expect(resolveContextCompactionPercent('claude', null, 200_000)).toBe(80)
    expect(resolveContextCompactionPercent('codebuddy', null, 200_000)).toBe(70)
    expect(resolveContextCompactionPercent('codex', null, 200_000)).toBe(70)
    expect(resolveContextCompactionPercent('opencode', null, 200_000)).toBe(80)
    expect(resolveContextCompactionPercent('mimocode', null, 200_000)).toBe(80)
    expect(resolveContextCompactionPercent('qwencode', null, null)).toBe(80)
    expect(resolveContextCompactionPercent('pi', null, 200_000)).toBe(80)
    expect(resolveContextCompactionPercent('goose', null, 1_000_000)).toBe(80)
  })

  it('clamps explicit values to engine windows', () => {
    expect(resolveContextCompactionPercent('claude', 90, 200_000)).toBe(83)
    expect(resolveContextCompactionPercent('claude', 30, 200_000)).toBe(34)
    expect(resolveContextCompactionPercent('codebuddy', 90, 200_000)).toBe(70)
    expect(resolveContextCompactionPercent('codebuddy', 30, 200_000)).toBe(35)
    expect(resolveContextCompactionPercent('goose', 90, 1_000_000)).toBe(90)
    expect(resolveContextCompactionPercent('claude', 90, null)).toBe(80)
    expect(resolveContextCompactionPercent('goose', 50, null)).toBeNull()
    expect(resolveContextCompactionPercent('kimicode', 50, 200_000)).toBeNull()
  })

  it('uses auto windows for Claude/CodeBuddy', () => {
    expect(resolveClaudeAutoCompactWindow(200_000, 80)).toBe(193_000)
    expect(resolveCodeBuddyAutoCompactWindow(200_000, 70)).toBe(200_000)
  })

  it('hides sub-100K windows where the engine minimum exceeds the valid range', () => {
    expect(resolveCustomMaxPercent('claude', 80_000)).toBe(58)
    expect(resolveCustomMinPercent('claude', 80_000)).toBe(84)
    expect(resolveContextCompactionPercent('claude', 80, 80_000)).toBeNull()
    expect(resolveContextCompactionPercent('claude', 80, 64_000)).toBeNull()
    expect(resolveContextCompactionPercent('codebuddy', 70, 80_000)).toBeNull()
  })

  it('caps CodeBuddy auto window at 1M for 2M models', () => {
    expect(resolveCustomMaxPercent('codebuddy', 2_000_000)).toBe(70)
    expect(resolveCodeBuddyAutoCompactWindow(2_000_000, 70)).toBe(1_000_000)
  })

  it('exposes slider bounds', () => {
    expect(resolveCustomMaxPercent('claude', 200_000)).toBe(83)
    expect(resolveCustomMaxPercent('claude', 1_000_000)).toBe(90)
    expect(resolveCustomMaxPercent('codebuddy', 200_000)).toBe(70)
    expect(resolveCustomMinPercent('claude', 200_000)).toBe(34)
    expect(resolveCustomMinPercent('claude', 1_000_000)).toBe(30)
    expect(resolveCustomMinPercent('codebuddy', 200_000)).toBe(35)
  })
})
