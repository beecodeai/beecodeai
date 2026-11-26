/** buildAgentSdkOptions environment and provider routing tests. */

import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../src/runtime/claude/path.js', () => ({
  findClaudeCodePath: vi.fn().mockResolvedValue('/usr/bin/claude'),
}))

import { buildAgentSdkOptions } from '../../../src/runtime/claude/options'

const MINIMAL_BASE_ENV = { PATH: '/usr/bin', HOME: '/tmp/claude-options-test' }

function buildTestOptions(overrides?: Record<string, unknown>) {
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
  )
}

// ─── finalized session environment ────────────────────────────────

describe('buildAgentSdkOptions finalized session environment', () => {
  it('uses the explicitly finalized PATH without adding another owned prefix', async () => {
    const opts = await buildTestOptions()
    expect(opts.env).toEqual(MINIMAL_BASE_ENV)
  })

  it('passes the Worker-finalized environment through without rebuilding PATH', async () => {
    const baseEnv = {
      PATH: '/session/wrappers:/daemon/bin:/user/bin',
      CUSTOM_LOGIN_VALUE: 'preserved',
    }
    const opts = await buildAgentSdkOptions(
      '/tmp/workdir',
      false,
      undefined,
      undefined,
      undefined,
      'ignored-agent',
      'ignored-task',
      undefined,
      baseEnv,
    )
    expect(opts.env).toEqual(baseEnv)
  })
})

// ─── provider env 路由 ────────────────────────────────────

describe('buildAgentSdkOptions provider env routing', () => {
  // provider env（ANTHROPIC_*）必须通过 settings.env 传递，不能直接放 options.env。
  // 原因：~/.claude/settings.json 的 env 优先级高于 options.env，
  // 直接放 options.env 会被 settings.json 覆盖，导致切换 provider 时 API 返回 400。
  // settings.env 属于 "flag settings" 层，优先级最高。

  it('routes user.env to settings.env so provider vars survive settings.json override', async () => {
    const opts = await buildTestOptions({
      env: {
        ANTHROPIC_BASE_URL: 'https://api.example.com',
        ANTHROPIC_AUTH_TOKEN: 'sk-test-token',
        ANTHROPIC_MODEL: 'glm-5',
      },
    })
    expect(opts.settings).toBeDefined()
    const settings = opts.settings as Record<string, unknown>
    const env = settings.env as Record<string, string>
    expect(env.ANTHROPIC_BASE_URL).toBe('https://api.example.com')
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('sk-test-token')
    expect(settings).not.toHaveProperty('apiKeyHelper')
    expect(env.ANTHROPIC_MODEL).toBe('glm-5')
    for (const key of Object.keys(env)) {
      if (
        ![
          'ANTHROPIC_BASE_URL',
          'ANTHROPIC_AUTH_TOKEN',
          'ANTHROPIC_API_KEY',
          'ANTHROPIC_MODEL',
        ].includes(key)
      ) {
        expect(env[key]).toBe('')
      }
    }
  })

  it('passes a declared 1M window to Claude Code as the [1m] suffix', async () => {
    const opts = await buildTestOptions({
      env: {
        ANTHROPIC_BASE_URL: 'https://api.example.com',
        ANTHROPIC_AUTH_TOKEN: 'sk-test-token',
        ANTHROPIC_MODEL: 'mimo-v2.5-pro[1m]',
      },
    })
    const settings = opts.settings as Record<string, unknown>
    expect((settings.env as Record<string, string>).ANTHROPIC_MODEL).toBe('mimo-v2.5-pro[1m]')
  })

  it('normalizes other 1M spellings to the suffix Claude Code understands', async () => {
    const opts = await buildTestOptions({
      env: {
        ANTHROPIC_BASE_URL: 'https://api.example.com',
        ANTHROPIC_AUTH_TOKEN: 'sk-test-token',
        ANTHROPIC_MODEL: 'mimo-v2.5-pro[1.0m]',
      },
    })
    const settings = opts.settings as Record<string, unknown>
    expect((settings.env as Record<string, string>).ANTHROPIC_MODEL).toBe('mimo-v2.5-pro[1m]')
  })

  it.each(['mimo-v2.5-pro[128k]', 'mimo-v2.5-pro[700k]', 'mimo-v2.5-pro[2m]'])(
    'strips a context-window suffix Claude Code does not understand: %s',
    async (rawModel) => {
      const opts = await buildTestOptions({
        env: {
          ANTHROPIC_BASE_URL: 'https://api.example.com',
          ANTHROPIC_AUTH_TOKEN: 'sk-test-token',
          ANTHROPIC_MODEL: rawModel,
        },
      })
      const settings = opts.settings as Record<string, unknown>
      expect((settings.env as Record<string, string>).ANTHROPIC_MODEL).toBe('mimo-v2.5-pro')
    },
  )

  it('does NOT merge user.env into options.env (only process.env + daemon injection)', async () => {
    const opts = await buildTestOptions({
      env: {
        PROVIDER_CUSTOM_VAR: 'should-not-be-in-options-env',
      },
    })
    expect(opts.env!.PROVIDER_CUSTOM_VAR).toBeUndefined()
    const settings = opts.settings as Record<string, unknown>
    expect((settings.env as Record<string, string>).PROVIDER_CUSTOM_VAR).toBe(
      'should-not-be-in-options-env',
    )
  })

  it('options.env inherits the explicitly finalized PATH', async () => {
    const opts = await buildTestOptions({
      env: { ANTHROPIC_MODEL: 'glm-5' },
    })
    expect(opts.env!.PATH).toBeTruthy()
    expect(opts.env!.PATH).toBe(MINIMAL_BASE_ENV.PATH)
  })

  it('does not patch identity from adapter arguments', async () => {
    const opts = await buildAgentSdkOptions(
      '/tmp/workdir',
      false,
      undefined,
      { env: { ANTHROPIC_MODEL: 'glm-5' } },
      undefined,
      'agent-xyz',
      undefined,
      undefined,
      { PATH: '/user/bin' },
    )
    expect(opts.env!.BEECODEAI_AGENT_ID).toBeUndefined()
  })

  it('always disables Claude attribution in flag settings', async () => {
    const opts = await buildTestOptions()
    const settings = opts.settings as Record<string, unknown>
    expect(settings.attribution).toEqual({ commit: '', pr: '' })
  })

  it('preserves user-provided settings fields alongside env', async () => {
    const opts = await buildTestOptions({
      settings: { permissions: { allow: ['Bash(*)'] } },
      env: { ANTHROPIC_MODEL: 'glm-5' },
    })
    const settings = opts.settings as Record<string, unknown>
    expect(settings.permissions).toEqual({ allow: ['Bash(*)'] })
    expect(settings.attribution).toEqual({ commit: '', pr: '' })
    expect((settings.env as Record<string, string>).ANTHROPIC_MODEL).toBe('glm-5')
  })

  it('overrides user-provided attribution so task commits use the task git identity', async () => {
    const opts = await buildTestOptions({
      settings: {
        attribution: {
          commit: 'Co-Authored-By: Claude <noreply@anthropic.com>',
          pr: 'Generated with Claude Code',
        },
      },
    })
    const settings = opts.settings as Record<string, unknown>
    expect(settings.attribution).toEqual({ commit: '', pr: '' })
  })
})

it('rejects OpenAI-compatible provider config before it can reach argv or Anthropic auth', async () => {
  await expect(
    buildTestOptions({
      env: {
        OPENAI_BASE_URL: 'https://openai.example.test/v1',
        OPENAI_API_KEY: 'openai-secret',
        OPENAI_MODEL: 'openai-model',
      },
    }),
  ).rejects.toThrow(/does not support OpenAI-compatible/)
})

it('rejects caller-controlled apiKeyHelper when provider credentials are present', async () => {
  await expect(
    buildTestOptions({
      env: { ANTHROPIC_AUTH_TOKEN: 'secret' },
      settings: { apiKeyHelper: '/untrusted/helper' },
    }),
  ).rejects.toThrow(/apiKeyHelper/)
})

it('rejects conflicting Anthropic authentication values', async () => {
  await expect(
    buildTestOptions({
      env: { ANTHROPIC_AUTH_TOKEN: 'token-a', ANTHROPIC_API_KEY: 'token-b' },
    }),
  ).rejects.toThrow(/multiple authentication secrets/)
})
