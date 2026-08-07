/** buildAgentSdkOptions environment and provider routing tests. */

import { describe, expect, it } from 'vitest'

import { buildAgentSdkOptions } from '../../../src/runtime/claude/options'

// ─── finalized session environment ────────────────────────────────

describe('buildAgentSdkOptions finalized session environment', () => {
  it('uses the process PATH without adding another owned prefix when no Worker env is supplied', async () => {
    const opts = await buildAgentSdkOptions('/tmp/workdir', false)
    expect(opts.env!.PATH).toBe(process.env.PATH)
  })

  it('passes the Worker-finalized environment through without rebuilding PATH or identity', async () => {
    const baseEnv = {
      PATH: '/session/wrappers:/daemon/bin:/user/bin',
      BEECODEAI_AGENT_ID: 'agent-final',
      BEECODEAI_TASK_ID: 'task-final',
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
    const opts = await buildAgentSdkOptions('/tmp/workdir', false, undefined, {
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
    expect(env.ANTHROPIC_MODEL).toBe('glm-5')
    for (const key of Object.keys(env)) {
      if (!['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL'].includes(key)) {
        expect(env[key]).toBe('')
      }
    }
  })

  it('does NOT merge user.env into options.env (only process.env + daemon injection)', async () => {
    const opts = await buildAgentSdkOptions('/tmp/workdir', false, undefined, {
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

  it('options.env inherits the already-finalized process PATH', async () => {
    const opts = await buildAgentSdkOptions('/tmp/workdir', false, undefined, {
      env: { ANTHROPIC_MODEL: 'glm-5' },
    })
    expect(opts.env!.PATH).toBeTruthy()
    expect(opts.env!.PATH).toBe(process.env.PATH)
  })

  it('does not patch identity from adapter arguments', async () => {
    const opts = await buildAgentSdkOptions(
      '/tmp/workdir',
      false,
      undefined,
      { env: { ANTHROPIC_MODEL: 'glm-5' } },
      undefined,
      'agent-xyz',
    )
    expect(opts.env!.BEECODEAI_AGENT_ID).toBeUndefined()
  })

  it('omits settings when user.env is empty', async () => {
    const opts = await buildAgentSdkOptions('/tmp/workdir', false)
    expect(opts.settings).toBeUndefined()
  })

  it('preserves user-provided settings fields alongside env', async () => {
    const opts = await buildAgentSdkOptions('/tmp/workdir', false, undefined, {
      settings: { permissions: { allow: ['Bash(*)'] } },
      env: { ANTHROPIC_MODEL: 'glm-5' },
    })
    const settings = opts.settings as Record<string, unknown>
    expect(settings.permissions).toEqual({ allow: ['Bash(*)'] })
    expect((settings.env as Record<string, string>).ANTHROPIC_MODEL).toBe('glm-5')
  })
})
