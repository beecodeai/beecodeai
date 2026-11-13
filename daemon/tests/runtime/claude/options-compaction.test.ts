/** buildAgentSdkOptions 上下文压缩（autoCompactWindow）测试。 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../src/runtime/claude/path.js', () => ({
  findClaudeCodePath: vi.fn().mockResolvedValue('/usr/bin/claude'),
}))

import {
  buildAgentSdkOptions,
  type ClaudeCompactionConfig,
} from '../../../src/runtime/claude/options'

const MINIMAL_BASE_ENV = { PATH: '/usr/bin', HOME: '/tmp/claude-options-test' }

function buildTestOptions(
  compaction?: ClaudeCompactionConfig,
  overrides?: Record<string, unknown>,
) {
  return buildAgentSdkOptions(
    '/tmp/workdir',
    false,
    undefined,
    overrides,
    undefined,
    undefined,
    undefined,
    undefined,
    MINIMAL_BASE_ENV,
    undefined,
    compaction,
  )
}

function flagSettings(opts: Awaited<ReturnType<typeof buildTestOptions>>) {
  return opts.settings as Record<string, unknown>
}

describe('buildAgentSdkOptions context compaction', () => {
  it('sets autoCompactWindow to floor(window * percent / 100) + 33000', async () => {
    const opts = await buildTestOptions({
      contextCompactionPercent: 80,
      contextWindow: 200_000,
    })
    // floor(200000 * 80 / 100) + 33000 = 160000 + 33000
    expect(flagSettings(opts).autoCompactWindow).toBe(193_000)
  })

  it('floors fractional trigger points before adding the 33K buffer', async () => {
    const opts = await buildTestOptions({
      contextCompactionPercent: 33,
      contextWindow: 200_000,
    })
    // floor(66000) + 33000 = 99000，但 autoCompactWindow 有 100K 下限
    expect(flagSettings(opts).autoCompactWindow).toBe(100_000)

    const odd = await buildTestOptions({
      contextCompactionPercent: 40,
      contextWindow: 199_999,
    })
    // floor(199999 * 40 / 100) = floor(79999.6) = 79999
    expect(flagSettings(odd).autoCompactWindow).toBe(112_999)
  })

  it('keeps existing settings fields when adding autoCompactWindow', async () => {
    const opts = await buildTestOptions(
      { contextCompactionPercent: 70, contextWindow: 200_000 },
      {
        settings: { permissions: { allow: ['Bash(*)'] } },
        env: { ANTHROPIC_MODEL: 'glm-5' },
      },
    )
    const settings = flagSettings(opts)
    expect(settings.autoCompactWindow).toBe(173_000)
    expect(settings.permissions).toEqual({ allow: ['Bash(*)'] })
    expect(settings.attribution).toEqual({ commit: '', pr: '' })
    expect((settings.env as Record<string, string>).ANTHROPIC_MODEL).toBe('glm-5')
  })

  it('does not set autoCompactWindow without a resolved percent', async () => {
    for (const compaction of [
      undefined,
      {},
      { contextWindow: 200_000 },
      { contextCompactionPercent: null, contextWindow: 200_000 },
    ] satisfies Array<ClaudeCompactionConfig | undefined>) {
      const opts = await buildTestOptions(compaction)
      expect(flagSettings(opts)).not.toHaveProperty('autoCompactWindow')
    }
  })

  it('does not set autoCompactWindow without a positive context window', async () => {
    for (const contextWindow of [undefined, 0, -1]) {
      const opts = await buildTestOptions({
        contextCompactionPercent: 80,
        contextWindow,
      })
      expect(flagSettings(opts)).not.toHaveProperty('autoCompactWindow')
    }
  })

  it('never uses CLAUDE_AUTOCOMPACT_PCT_OVERRIDE to express the threshold', async () => {
    const opts = await buildTestOptions(
      { contextCompactionPercent: 60, contextWindow: 200_000 },
      {
        env: {
          ANTHROPIC_BASE_URL: 'https://api.example.com',
          ANTHROPIC_AUTH_TOKEN: 'sk-test-token',
        },
      },
    )
    const settings = flagSettings(opts)
    expect(settings.autoCompactWindow).toBe(153_000)
    expect(settings.env).not.toHaveProperty('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE')
    expect(opts.env).not.toHaveProperty('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE')
  })
})
