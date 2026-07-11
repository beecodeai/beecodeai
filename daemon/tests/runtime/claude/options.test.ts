/**
 * Claude buildAgentSdkOptions + resolveStaleEnvOverrides + DEFAULT_DISABLED_TOOLS 单元测试
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// mock SDK 的 getSessionInfo（buildAgentSdkOptions 用它判断 transcript 是否存在）
vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()
  return {
    ...actual,
    getSessionInfo: vi.fn(),
  }
})

// 在 mock 之后 import，确保拿到的是 mock 版本
import { getSessionInfo } from '@anthropic-ai/claude-agent-sdk'
import {
  buildAgentSdkOptions,
  DEFAULT_DISABLED_TOOLS,
  resolveStaleEnvOverrides,
} from '../../../src/runtime/claude/options'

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

    // example-like provider: only AUTH_TOKEN and BASE_URL
    const userEnv = {
      ANTHROPIC_AUTH_TOKEN: 'new-token',
      ANTHROPIC_BASE_URL: 'https://api.example.com',
    }
    const result = resolveStaleEnvOverrides(userEnv, settingsPath)

    // Provider-defined keys preserved
    expect(result.ANTHROPIC_AUTH_TOKEN).toBe('new-token')
    expect(result.ANTHROPIC_BASE_URL).toBe('https://api.example.com')

    // Stale keys overridden to empty string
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

    // glm52-like provider: defines all model keys
    const userEnv = {
      ANTHROPIC_AUTH_TOKEN: 'glm-token',
      ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/anthropic',
      ANTHROPIC_MODEL: 'glm-5.2[1m]',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-4.7',
    }
    const result = resolveStaleEnvOverrides(userEnv, settingsPath)

    // Provider values preserved, not overridden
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

    // ANTHROPIC_MODEL was stale → overridden
    expect(result.ANTHROPIC_MODEL).toBe('')

    // Non-ANTHROPIC/CLAUDE keys should NOT appear
    expect(result.MY_CUSTOM_VAR).toBeUndefined()
    expect(result.DISABLE_COST_WARNINGS).toBeUndefined()

    // CLAUDE_CODE_THEME starts with CLAUDE_ → matches the prefix, overridden to ""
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

    // CLAUDE_MODEL was stale → overridden
    expect(result.CLAUDE_MODEL).toBe('')
    // CLAUDE_BASE_URL was in settings.json but not in userEnv → overridden
    expect(result.CLAUDE_BASE_URL).toBe('')
    // Provider keys preserved
    expect(result.ANTHROPIC_AUTH_TOKEN).toBe('new-token')
    expect(result.ANTHROPIC_BASE_URL).toBe('https://new.example.com')
  })
})

describe('buildAgentSdkOptions', () => {
  beforeEach(() => {
    vi.mocked(getSessionInfo).mockReset()
  })

  it('sets cwd from workdir argument', async () => {
    const opts = await buildAgentSdkOptions('/tmp/workdir', false)
    expect(opts.cwd).toBe('/tmp/workdir')
  })

  it('forces permissionMode to bypassPermissions', async () => {
    const opts = await buildAgentSdkOptions('/tmp/workdir', false)
    expect(opts.permissionMode).toBe('bypassPermissions')
  })

  it('forces allowDangerouslySkipPermissions to true', async () => {
    const opts = await buildAgentSdkOptions('/tmp/workdir', false)
    expect(opts.allowDangerouslySkipPermissions).toBe(true)
  })

  it('disallows Plan/Worktree/AskUserQuestion tools by default', async () => {
    const opts = await buildAgentSdkOptions('/tmp/workdir', false)
    expect(opts.disallowedTools).toEqual(
      expect.arrayContaining([
        'EnterPlanMode',
        'ExitPlanMode',
        'EnterWorktree',
        'ExitWorktree',
        'AskUserQuestion',
      ]),
    )
  })

  it('exposes DEFAULT_DISABLED_TOOLS containing exactly the 5 tools', () => {
    expect(DEFAULT_DISABLED_TOOLS).toEqual([
      'EnterPlanMode',
      'ExitPlanMode',
      'EnterWorktree',
      'ExitWorktree',
      'AskUserQuestion',
    ])
  })

  it('merges caller-provided disallowedTools with defaults, deduped', async () => {
    const opts = await buildAgentSdkOptions('/tmp/workdir', false, undefined, {
      disallowedTools: ['Bash', 'ExitPlanMode', 'WebSearch'],
    })
    expect(opts.disallowedTools).toEqual(
      expect.arrayContaining([
        'EnterPlanMode',
        'ExitPlanMode',
        'EnterWorktree',
        'ExitWorktree',
        'AskUserQuestion',
        'Bash',
        'WebSearch',
      ]),
    )
    // 去重：ExitPlanMode 只出现一次
    const planCount = opts.disallowedTools!.filter((t) => t === 'ExitPlanMode').length
    expect(planCount).toBe(1)
  })

  it('rejects caller attempt to override permissionMode (safety)', async () => {
    const opts = await buildAgentSdkOptions('/tmp/workdir', false, undefined, {
      permissionMode: 'default',
    })
    expect(opts.permissionMode).toBe('bypassPermissions')
  })

  it('rejects caller attempt to disable allowDangerouslySkipPermissions (safety)', async () => {
    const opts = await buildAgentSdkOptions('/tmp/workdir', false, undefined, {
      allowDangerouslySkipPermissions: false,
    })
    expect(opts.allowDangerouslySkipPermissions).toBe(true)
  })

  it('preserves other caller-provided fields (model, maxTurns)', async () => {
    const opts = await buildAgentSdkOptions('/tmp/workdir', false, undefined, {
      model: 'claude-sonnet-4-6',
      maxTurns: 10,
    })
    expect(opts.model).toBe('claude-sonnet-4-6')
    expect(opts.maxTurns).toBe(10)
  })

  it('handles undefined overrides gracefully', async () => {
    const opts = await buildAgentSdkOptions('/tmp/workdir', false)
    expect(opts.cwd).toBe('/tmp/workdir')
    expect(opts.permissionMode).toBe('bypassPermissions')
    expect(opts.allowDangerouslySkipPermissions).toBe(true)
    expect(opts.disallowedTools).toHaveLength(5)
  })

  describe('env.PATH injection', () => {
    it('injects project bin/ at front of PATH so agent subprocesses can find beecodeai', async () => {
      const opts = await buildAgentSdkOptions('/tmp/workdir', false)
      expect(opts.env).toBeDefined()
      expect(opts.env!.PATH).toBeTruthy()
      // PATH 第一段必须是项目 bin/ 目录（优先级最高，agent shell 能直接找到 beecodeai）
      const firstSegment = opts.env!.PATH.split(':')[0]
      expect(firstSegment.endsWith('/bin')).toBe(true)
    })

    it('preserves original PATH segments (agent still needs system commands)', async () => {
      const opts = await buildAgentSdkOptions('/tmp/workdir', false)
      // 原 PATH 必须保留在后（agent 还要用 git/node/npm 等系统命令）
      const originalPath = process.env.PATH ?? ''
      if (originalPath) {
        const optsPathTail = opts.env!.PATH.slice(opts.env!.PATH.indexOf(':') + 1)
        expect(optsPathTail).toBe(originalPath)
      }
    })
  })

  describe('provider env routing (user.env → settings.env, not options.env)', () => {
    // provider env（ANTHROPIC_*）必须通过 settings.env 传递，不能直接放 options.env。
    // 原因：~/.claude/settings.json 的 env 优先级高于命令行环境变量（options.env），
    // 直接放 options.env 会被 settings.json 覆盖，导致切换 provider 时 API 返回 400。
    // settings.env 属于 "flag settings" 层，优先级最高（见 commit 982a57b）。

    it('routes user.env to settings.env so provider vars survive settings.json override', async () => {
      const opts = await buildAgentSdkOptions('/tmp/workdir', false, undefined, {
        env: {
          ANTHROPIC_BASE_URL: 'https://api.example.com',
          ANTHROPIC_AUTH_TOKEN: 'sk-test-token',
          ANTHROPIC_MODEL: 'glm-5',
        },
      })
      // provider env 必须走 settings.env（flag settings 层，最高优先级）
      expect(opts.settings).toBeDefined()
      const settings = opts.settings as Record<string, unknown>
      const env = settings.env as Record<string, string>
      // Provider-defined keys preserved
      expect(env.ANTHROPIC_BASE_URL).toBe('https://api.example.com')
      expect(env.ANTHROPIC_AUTH_TOKEN).toBe('sk-test-token')
      expect(env.ANTHROPIC_MODEL).toBe('glm-5')
      // Any extra ANTHROPIC_* keys from real settings.json must be overridden to ""
      for (const key of Object.keys(env)) {
        if (!['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL'].includes(key)) {
          expect(env[key]).toBe('')
        }
      }
    })

    it('does NOT merge user.env into options.env (only process.env + daemon injection)', async () => {
      // user.env 的自定义变量（非 process.env 已有的）不应出现在 options.env
      const opts = await buildAgentSdkOptions('/tmp/workdir', false, undefined, {
        env: {
          PROVIDER_CUSTOM_VAR: 'should-not-be-in-options-env',
        },
      })
      // 自定义变量只走 settings.env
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
      // PATH 在 options.env（子进程需要找系统命令）
      expect(opts.env!.PATH).toBeTruthy()
      const firstSegment = opts.env!.PATH.split(':')[0]
      expect(firstSegment.endsWith('/bin')).toBe(true)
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
      // BEECODEAI_AGENT_ID 是 daemon 注入的子进程标识，放 options.env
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
      // 用户传的 settings 字段保留
      expect(settings.permissions).toEqual({ allow: ['Bash(*)'] })
      // provider env 合并进去
      expect((settings.env as Record<string, string>).ANTHROPIC_MODEL).toBe('glm-5')
    })

    describe('stale settings.json env cleanup (resolveStaleEnvOverrides integration)', () => {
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

        const opts = await buildAgentSdkOptions('/tmp/workdir', false, undefined, {
          env: {
            ANTHROPIC_AUTH_TOKEN: 'new-token',
            ANTHROPIC_BASE_URL: 'https://api.example.com',
          },
        })

        const settings = opts.settings as Record<string, unknown>
        const env = settings.env as Record<string, string>

        // Provider keys preserved
        expect(env.ANTHROPIC_AUTH_TOKEN).toBe('new-token')
        expect(env.ANTHROPIC_BASE_URL).toBe('https://api.example.com')

        // Stale keys overridden to empty string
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

        const opts = await buildAgentSdkOptions('/tmp/workdir', false, undefined, {
          env: {
            ANTHROPIC_AUTH_TOKEN: 'glm-token',
            ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/anthropic',
            ANTHROPIC_MODEL: 'glm-5.2[1m]',
            ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-4.7',
          },
        })

        const settings = opts.settings as Record<string, unknown>
        const env = settings.env as Record<string, string>

        // Provider values preserved
        expect(env.ANTHROPIC_MODEL).toBe('glm-5.2[1m]')
        expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('glm-4.7')
      })

      it('does not override anything when settings.json has no env block', async () => {
        writeFileSync(settingsPath, JSON.stringify({ permissions: { allow: ['Bash(*)'] } }))

        const opts = await buildAgentSdkOptions('/tmp/workdir', false, undefined, {
          env: {
            ANTHROPIC_AUTH_TOKEN: 'token',
            ANTHROPIC_BASE_URL: 'https://example.com',
          },
        })

        const settings = opts.settings as Record<string, unknown>
        const env = settings.env as Record<string, string>

        // Provider keys passed through unchanged
        expect(env.ANTHROPIC_AUTH_TOKEN).toBe('token')
        expect(env.ANTHROPIC_BASE_URL).toBe('https://example.com')
        // No stale keys added since there's no env block
        expect(Object.keys(env)).toHaveLength(2)
      })
    })
  })

  describe('sessionId vs resume selection (isResume-driven)', () => {
    it('omits both sessionId and resume when sessionId arg is undefined', async () => {
      const opts = await buildAgentSdkOptions('/tmp/workdir', false)
      expect(opts.sessionId).toBeUndefined()
      expect(opts.resume).toBeUndefined()
    })

    it('uses resume when isResume=true, skipping getSessionInfo', async () => {
      // isResume 传入时直接决策，不调 getSessionInfo
      const opts = await buildAgentSdkOptions('/tmp/workdir', true, undefined, undefined, 'uuid-r')

      expect(opts.resume).toBe('uuid-r')
      expect(opts.sessionId).toBeUndefined()
      expect(getSessionInfo).not.toHaveBeenCalled()
    })

    it('uses sessionId when isResume=false, skipping getSessionInfo', async () => {
      // isResume=false 时直接走新建路径，不调 getSessionInfo
      const opts = await buildAgentSdkOptions('/tmp/workdir', false, undefined, undefined, 'uuid-n')

      expect(opts.sessionId).toBe('uuid-n')
      expect(opts.resume).toBeUndefined()
      expect(getSessionInfo).not.toHaveBeenCalled()
    })

    it('rejects caller-provided resume in overrides (defense in depth)', async () => {
      // resume/sessionId 是 daemon-internal 字段，由 daemon 基于 isResume 决策。
      // 调用方在 overrides 里传会破坏 daemon 恢复逻辑 —— 必须显式抛错，
      // 而不是静默删除（曾经是 delete，违背调用方意图）。

      await expect(
        buildAgentSdkOptions(
          '/tmp/workdir',
          false,
          undefined,
          { resume: 'caller-attempt' },
          'daemon-uuid',
        ),
      ).rejects.toThrow(/resume.*不允许传入|not allowed/i)
    })

    it('rejects caller-provided sessionId in overrides (defense in depth)', async () => {
      await expect(
        buildAgentSdkOptions(
          '/tmp/workdir',
          false,
          undefined,
          { sessionId: 'caller-attempt' },
          'daemon-uuid',
        ),
      ).rejects.toThrow(/sessionId.*不允许传入|not allowed/i)
    })
  })

  describe('new SDK options (settingSources, extraArgs, streaming, hooks)', () => {
    it('sets settingSources to load all config levels', async () => {
      const opts = await buildAgentSdkOptions('/tmp/workdir', false)
      expect(opts.settingSources).toEqual(['user', 'project', 'local'])
    })

    it('sets extraArgs with replay-user-messages flag', async () => {
      const opts = await buildAgentSdkOptions('/tmp/workdir', false)
      expect(opts.extraArgs).toEqual({ 'replay-user-messages': null })
    })

    it('disables includePartialMessages to reduce websocket traffic', async () => {
      const opts = await buildAgentSdkOptions('/tmp/workdir', false)
      expect(opts.includePartialMessages).toBe(false)
    })

    it('enables forwardSubagentText for subagent content', async () => {
      const opts = await buildAgentSdkOptions('/tmp/workdir', false)
      expect(opts.forwardSubagentText).toBe(true)
    })

    it('enables includeHookEvents for hook lifecycle visibility', async () => {
      const opts = await buildAgentSdkOptions('/tmp/workdir', false)
      expect(opts.includeHookEvents).toBe(true)
    })
  })

  describe('stderr hook (SDK subprocess stderr → daemon log)', () => {
    it('attaches stderr callback to options', async () => {
      const opts = await buildAgentSdkOptions('/tmp/workdir', false)
      expect(typeof opts.stderr).toBe('function')
    })

    it('writes each stderr line to console.error with [sdk:stderr session=X] prefix', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const opts = await buildAgentSdkOptions(
          '/tmp/workdir',
          false,
          undefined,
          undefined,
          'sid-1',
        )
        opts.stderr!('line 1\nline 2\n')
        expect(errSpy).toHaveBeenCalledWith('[sdk:stderr session=sid-1] line 1')
        expect(errSpy).toHaveBeenCalledWith('[sdk:stderr session=sid-1] line 2')
      } finally {
        errSpy.mockRestore()
      }
    })

    it('handles stderr chunk without trailing newline', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const opts = await buildAgentSdkOptions(
          '/tmp/workdir',
          false,
          undefined,
          undefined,
          'sid-2',
        )
        opts.stderr!('single line')
        expect(errSpy).toHaveBeenCalledWith('[sdk:stderr session=sid-2] single line')
      } finally {
        errSpy.mockRestore()
      }
    })

    it('uses "unknown" prefix when sessionId is not provided', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const opts = await buildAgentSdkOptions('/tmp/workdir', false)
        opts.stderr!('test')
        expect(errSpy).toHaveBeenCalledWith('[sdk:stderr session=unknown] test')
      } finally {
        errSpy.mockRestore()
      }
    })

    it('skips empty lines (no spam)', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const opts = await buildAgentSdkOptions(
          '/tmp/workdir',
          false,
          undefined,
          undefined,
          'sid-3',
        )
        opts.stderr!('real line\n\n\n')
        // 只打 non-empty 行
        expect(errSpy).toHaveBeenCalledTimes(1)
        expect(errSpy).toHaveBeenCalledWith('[sdk:stderr session=sid-3] real line')
      } finally {
        errSpy.mockRestore()
      }
    })
  })
})
