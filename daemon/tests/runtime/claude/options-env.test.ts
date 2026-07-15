/**
 * buildAgentSdkOptions env 相关测试（PATH 注入 + provider env 路由）
 */

import { describe, expect, it } from 'vitest'

import { buildAgentSdkOptions } from '../../../src/runtime/claude/options'

// ─── env.PATH 注入 ────────────────────────────────────

describe('buildAgentSdkOptions env.PATH injection', () => {
  it('injects WRAPPERS_DIR and project bin/ at front of PATH', async () => {
    const opts = await buildAgentSdkOptions('/tmp/workdir', false)
    expect(opts.env).toBeDefined()
    expect(opts.env!.PATH).toBeTruthy()
    const segments = opts.env!.PATH.split(':')
    // WRAPPERS_DIR first (rendered guard wrappers), BIN_DIR second (beecodeai CLI + fallback stubs)
    expect(segments[0]).toBeTruthy()
    expect(segments[1].endsWith('/bin')).toBe(true)
  })

  it('preserves original PATH segments (agent still needs system commands)', async () => {
    const opts = await buildAgentSdkOptions('/tmp/workdir', false)
    const originalPath = process.env.PATH ?? ''
    if (originalPath) {
      // The injected prefix is "WRAPPERS_DIR:BIN_DIR:" (two segments + colon)
      const prefixEnd = opts.env!.PATH.indexOf(':', opts.env!.PATH.indexOf(':') + 1) + 1
      const optsPathTail = opts.env!.PATH.slice(prefixEnd)
      expect(optsPathTail).toBe(originalPath)
    }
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

  it('options.env still has daemon-injected PATH (process.env for subprocess)', async () => {
    const opts = await buildAgentSdkOptions('/tmp/workdir', false, undefined, {
      env: { ANTHROPIC_MODEL: 'glm-5' },
    })
    expect(opts.env!.PATH).toBeTruthy()
    const segments = opts.env!.PATH.split(':')
    // WRAPPERS_DIR first, BIN_DIR second
    expect(segments[1].endsWith('/bin')).toBe(true)
  })

  it('injects BEECODEAI_AGENT_ID into options.env (not settings.env)', async () => {
    const opts = await buildAgentSdkOptions(
      '/tmp/workdir',
      false,
      undefined,
      { env: { ANTHROPIC_MODEL: 'glm-5' } },
      undefined,
      'agent-xyz',
    )
    expect(opts.env!.BEECODEAI_AGENT_ID).toBe('agent-xyz')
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
