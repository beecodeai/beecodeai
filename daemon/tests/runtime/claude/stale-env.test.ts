/**
 * resolveStaleEnvOverrides 单元测试 + buildAgentSdkOptions 集成验证
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// mock SDK 的 getSessionInfo（buildAgentSdkOptions 内部调用）
vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()
  return {
    ...actual,
    getSessionInfo: vi.fn(),
  }
})

import {
  buildAgentSdkOptions,
  CLAUDE_API_KEY_HELPER_ENV,
  resolveStaleEnvOverrides,
} from '../../../src/runtime/claude/options'

// ─── resolveStaleEnvOverrides 单元测试 ────────────────────────────

describe('resolveStaleEnvOverrides', () => {
  const tempHome = mkdtempSync(path.join(tmpdir(), 'beecodeai-stale-test-'))
  const settingsDir = path.join(tempHome, '.claude')
  const settingsPath = path.join(settingsDir, 'settings.json')

  beforeAll(() => {
    mkdirSync(settingsDir, { recursive: true })
  })

  afterAll(() => {
    rmSync(tempHome, { recursive: true, force: true })
  })

  beforeEach(() => {
    try {
      rmSync(settingsPath, { force: true })
    } catch {
      // ignore
    }
  })

  it('returns userEnv unchanged when settings.json does not exist', () => {
    const userEnv = {
      ANTHROPIC_AUTH_TOKEN: 'token',
      ANTHROPIC_BASE_URL: 'https://example.com',
    }
    const result = resolveStaleEnvOverrides(userEnv, settingsPath)
    expect(result).toEqual(userEnv)
  })

  it('returns userEnv unchanged when settings.json has no env block', () => {
    writeFileSync(settingsPath, JSON.stringify({ permissions: { allow: ['Bash(*)'] } }))
    const userEnv = { ANTHROPIC_AUTH_TOKEN: 'token' }
    const result = resolveStaleEnvOverrides(userEnv, settingsPath)
    expect(result).toEqual(userEnv)
  })

  it('sets stale ANTHROPIC_MODEL to empty string when provider does not define it', () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({
        env: {
          ANTHROPIC_MODEL: 'mimo-v2.5-pro[1m]',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'mimo-v2.5[1m]',
          ANTHROPIC_AUTH_TOKEN: 'old-token',
        },
      }),
    )

    const userEnv = {
      ANTHROPIC_AUTH_TOKEN: 'new-token',
      ANTHROPIC_BASE_URL: 'https://api.example.com',
    }
    const result = resolveStaleEnvOverrides(userEnv, settingsPath)

    expect(result.ANTHROPIC_AUTH_TOKEN).toBe('new-token')
    expect(result.ANTHROPIC_BASE_URL).toBe('https://api.example.com')
    expect(result.ANTHROPIC_MODEL).toBe('')
    expect(result.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('')
  })

  it('does not override ANTHROPIC_MODEL when provider defines it', () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({
        env: {
          ANTHROPIC_MODEL: 'old-model',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'old-haiku',
        },
      }),
    )

    const userEnv = {
      ANTHROPIC_AUTH_TOKEN: 'glm-token',
      ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/anthropic',
      ANTHROPIC_MODEL: 'glm-5.2[1m]',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-4.7',
    }
    const result = resolveStaleEnvOverrides(userEnv, settingsPath)

    expect(result.ANTHROPIC_MODEL).toBe('glm-5.2[1m]')
    expect(result.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('glm-4.7')
    expect(result.ANTHROPIC_AUTH_TOKEN).toBe('glm-token')
  })

  it('does not add non-ANTHROPIC/CLAUDE keys from settings.json', () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({
        env: {
          ANTHROPIC_MODEL: 'stale',
          MY_CUSTOM_VAR: 'keep-me',
          DISABLE_COST_WARNINGS: '1',
          CLAUDE_CODE_THEME: 'dark',
        },
      }),
    )

    const userEnv = {
      ANTHROPIC_AUTH_TOKEN: 'new-token',
      ANTHROPIC_BASE_URL: 'https://example.com',
    }
    const result = resolveStaleEnvOverrides(userEnv, settingsPath)

    expect(result.ANTHROPIC_MODEL).toBe('')
    expect(result.MY_CUSTOM_VAR).toBeUndefined()
    expect(result.DISABLE_COST_WARNINGS).toBeUndefined()
    expect(result.CLAUDE_CODE_THEME).toBe('')
  })

  it('handles malformed settings.json gracefully', () => {
    writeFileSync(settingsPath, 'not valid json {{{')
    const userEnv = { ANTHROPIC_AUTH_TOKEN: 'token' }
    const result = resolveStaleEnvOverrides(userEnv, settingsPath)
    expect(result).toEqual(userEnv)
  })

  it('handles CLAUDE_* prefix keys the same as ANTHROPIC_*', () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({
        env: {
          CLAUDE_MODEL: 'old-claude-model',
          CLAUDE_BASE_URL: 'http://old',
        },
      }),
    )

    const userEnv = {
      ANTHROPIC_AUTH_TOKEN: 'new-token',
      ANTHROPIC_BASE_URL: 'https://new.example.com',
    }
    const result = resolveStaleEnvOverrides(userEnv, settingsPath)

    expect(result.CLAUDE_MODEL).toBe('')
    expect(result.CLAUDE_BASE_URL).toBe('')
    expect(result.ANTHROPIC_AUTH_TOKEN).toBe('new-token')
    expect(result.ANTHROPIC_BASE_URL).toBe('https://new.example.com')
  })
})

// ─── buildAgentSdkOptions 内 stale 集成验证 ──────────────────────

describe('buildAgentSdkOptions stale settings.json env cleanup', () => {
  const tempHome = mkdtempSync(path.join(tmpdir(), 'beecodeai-options-stale-test-'))
  const settingsDir = path.join(tempHome, '.claude')
  const settingsPath = path.join(settingsDir, 'settings.json')
  let originalHome: string | undefined

  beforeAll(() => {
    mkdirSync(settingsDir, { recursive: true })
    originalHome = process.env.HOME
    process.env.HOME = tempHome
  })

  afterAll(() => {
    if (originalHome !== undefined) {
      process.env.HOME = originalHome
    } else {
      delete process.env.HOME
    }
    rmSync(tempHome, { recursive: true, force: true })
  })

  beforeEach(() => {
    try {
      rmSync(settingsPath, { force: true })
    } catch {
      // ignore
    }
  })

  function buildTestOptions(overrides: Record<string, unknown>) {
    return buildAgentSdkOptions(
      '/tmp/workdir',
      false,
      undefined,
      overrides,
      undefined,
      undefined,
      undefined,
      undefined,
      { PATH: '/usr/bin', HOME: tempHome },
    )
  }

  it('overrides stale ANTHROPIC_MODEL to "" when provider does not define it', async () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({
        env: {
          ANTHROPIC_MODEL: 'mimo-v2.5-pro[1m]',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'mimo-v2.5[1m]',
          ANTHROPIC_AUTH_TOKEN: 'old-token',
        },
      }),
    )

    const opts = await buildTestOptions({
      env: {
        ANTHROPIC_AUTH_TOKEN: 'new-token',
        ANTHROPIC_BASE_URL: 'https://api.example.com',
      },
    })

    const settings = opts.settings as Record<string, unknown>
    const env = settings.env as Record<string, string>

    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('')
    expect(opts.env![CLAUDE_API_KEY_HELPER_ENV]).toBe('new-token')
    expect(env.ANTHROPIC_BASE_URL).toBe('https://api.example.com')
    expect(env.ANTHROPIC_MODEL).toBe('')
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('')
  })

  it('does not override model keys when provider defines them all', async () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({
        env: {
          ANTHROPIC_MODEL: 'old-model',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'old-haiku',
        },
      }),
    )

    const opts = await buildTestOptions({
      env: {
        ANTHROPIC_AUTH_TOKEN: 'glm-token',
        ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/anthropic',
        ANTHROPIC_MODEL: 'glm-5.2[1m]',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-4.7',
      },
    })

    const settings = opts.settings as Record<string, unknown>
    const env = settings.env as Record<string, string>

    expect(env.ANTHROPIC_MODEL).toBe('glm-5.2[1m]')
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('glm-4.7')
  })

  it('does not override anything when settings.json has no env block', async () => {
    writeFileSync(settingsPath, JSON.stringify({ permissions: { allow: ['Bash(*)'] } }))

    const opts = await buildTestOptions({
      env: {
        ANTHROPIC_AUTH_TOKEN: 'token',
        ANTHROPIC_BASE_URL: 'https://example.com',
      },
    })

    const settings = opts.settings as Record<string, unknown>
    const env = settings.env as Record<string, string>

    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('')
    expect(opts.env![CLAUDE_API_KEY_HELPER_ENV]).toBe('token')
    expect(env.ANTHROPIC_BASE_URL).toBe('https://example.com')
    expect(Object.keys(env)).toEqual(
      expect.arrayContaining(['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY']),
    )
  })
})
