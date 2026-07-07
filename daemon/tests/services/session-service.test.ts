/**
 * agent-options / workdir / session-lifecycle / session-service 单元测试
 *
 * 验证：
 *  - buildAgentSdkOptions（SDK Options 构造）
 *  - cloneRepo / runInitScript / prepareWorkdir / prepareWorkdirForAgent（workdir 准备）
 *  - ensureSessionOpen provider resolution（session 生命周期）
 */

import { execSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// mock SDK 的 getSessionInfo（buildAgentSdkOptions 用它判断 transcript 是否存在）
vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()
  return {
    ...actual,
    getSessionInfo: vi.fn(),
  }
})

// mock db/sessions for markSessionFailed 等错误路径
vi.mock('../../src/db/sessions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/sessions.js')>()
  return {
    ...actual,
    closeSession: vi.fn(() => ({ id: 's-dummy', ended_at: Date.now() })),
    getSession: vi.fn(() => ({
      id: 's-dummy',
      task_id: 't-dummy',
      agent_id: 'a-dummy',
      workdir: '/tmp/dummy',
      runtime_type: 'claude',
      runtime_session_id: null,
      last_consumed_event_id: 0,
      created_at: 0,
      ended_at: null,
    })),
  }
})

// 在 mock 之后 import，确保拿到的是 mock 版本
import { getSessionInfo } from '@anthropic-ai/claude-agent-sdk'
import {
  buildAgentSdkOptions,
  DEFAULT_DISABLED_TOOLS,
  resolveStaleEnvOverrides,
} from '../../src/services/agent-options'
import {
  cloneRepo,
  prepareWorkdir,
  prepareWorkdirForAgent,
  runInitScript,
} from '../../src/services/workdir'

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

describe('cloneRepo', () => {
  const tempBase = mkdtempSync(path.join(tmpdir(), 'beecodeai-clone-test-'))
  let testCounter = 0

  afterEach(() => {
    rmSync(tempBase, { recursive: true, force: true })
    // 清理本测试创建的 cache，避免污染其他测试
    const cacheDir = path.join(homedir(), '.beecodeai', '.cache', `test-repo-${testCounter}`)
    rmSync(cacheDir, { recursive: true, force: true })
    testCounter++
  })

  it('git_url 为 null 时返回 null', async () => {
    const workdir = path.join(tempBase, 'test1')
    mkdirSync(workdir, { recursive: true })
    const result = await cloneRepo(workdir, {
      id: `test-repo-${testCounter}`,
      git_url: null,
      branch: 'main',
    })
    expect(result).toBeNull()
  })

  it('目录已有 .git 时返回 null', async () => {
    const workdir = path.join(tempBase, 'test2')
    mkdirSync(path.join(workdir, '.git'), { recursive: true })
    const result = await cloneRepo(workdir, {
      id: `test-repo-${testCounter}`,
      git_url: 'https://example.com/repo.git',
      branch: 'main',
    })
    expect(result).toBeNull()
  })

  it('clone 失败时返回错误信息', async () => {
    const workdir = path.join(tempBase, 'test3')
    mkdirSync(workdir, { recursive: true })
    const result = await cloneRepo(workdir, {
      id: `test-repo-${testCounter}`,
      git_url: 'https://invalid-url-that-does-not-exist.git',
      branch: 'main',
    })
    expect(result).not.toBeNull()
    expect(typeof result).toBe('string')
  })
})

describe('runInitScript', () => {
  const tempBase = mkdtempSync(path.join(tmpdir(), 'beecodeai-init-test-'))

  afterEach(() => {
    rmSync(tempBase, { recursive: true, force: true })
  })

  it('脚本不存在时返回 null', async () => {
    const workdir = path.join(tempBase, 'test1')
    mkdirSync(workdir, { recursive: true })
    const result = await runInitScript(workdir, 'agent-1', 'task-1')
    expect(result).toBeNull()
  })

  it('脚本执行成功时返回 null', async () => {
    const workdir = path.join(tempBase, 'test2')
    mkdirSync(path.join(workdir, '.beecodeai'), { recursive: true })
    const scriptPath = path.join(workdir, '.beecodeai', 'init.sh')
    writeFileSync(scriptPath, '#!/bin/bash\necho "hello"')
    chmodSync(scriptPath, 0o755)
    const result = await runInitScript(workdir, 'agent-1', 'task-1', true)
    expect(result).toBeNull()
  })

  it('脚本执行失败时返回错误信息', async () => {
    const workdir = path.join(tempBase, 'test3')
    mkdirSync(path.join(workdir, '.beecodeai'), { recursive: true })
    const scriptPath = path.join(workdir, '.beecodeai', 'init.sh')
    writeFileSync(scriptPath, '#!/bin/bash\nexit 1')
    chmodSync(scriptPath, 0o755)
    const result = await runInitScript(workdir, 'agent-1', 'task-1', true)
    expect(result).not.toBeNull()
    expect(typeof result).toBe('string')
  })

  it('allow_init_script=false 时不执行 init.sh', async () => {
    const workdir = path.join(tempBase, 'test-disabled')
    mkdirSync(path.join(workdir, '.beecodeai'), { recursive: true })
    const scriptPath = path.join(workdir, '.beecodeai', 'init.sh')
    writeFileSync(scriptPath, '#!/bin/bash\ntouch .beecodeai/init-ran')
    chmodSync(scriptPath, 0o755)
    const result = await runInitScript(workdir, 'agent-1', 'task-1', false)
    expect(result).toBeNull()
    expect(existsSync(path.join(workdir, '.beecodeai', 'init-ran'))).toBe(false)
  })
})

describe('prepareWorkdirForAgent', () => {
  const tempBase = mkdtempSync(path.join(tmpdir(), 'beecodeai-prepare-agent-test-'))
  let testCounter = 0

  afterEach(() => {
    rmSync(tempBase, { recursive: true, force: true })
    // 清理本测试创建的 cache，避免污染其他测试
    const cacheDir = path.join(homedir(), '.beecodeai', '.cache', `test-prepare-${testCounter}`)
    rmSync(cacheDir, { recursive: true, force: true })
    testCounter++
  })

  it('cache 更新失败(warning)但克隆成功时仍跑 init.sh（P0 守护）', async () => {
    // 1. 创建 file:// origin，commit 含 .beecodeai/init.sh（内容：touch .beecodeai/init-ran）
    const originRepo = path.join(tempBase, 'origin.git')
    mkdirSync(originRepo, { recursive: true })
    execSync('git init --bare', { cwd: originRepo })

    const workDir = path.join(tempBase, 'work')
    mkdirSync(workDir, { recursive: true })
    execSync('git init', { cwd: workDir })
    execSync('git config user.email "test@test.com"', { cwd: workDir })
    execSync('git config user.name "Test"', { cwd: workDir })
    mkdirSync(path.join(workDir, '.beecodeai'), { recursive: true })
    writeFileSync(
      path.join(workDir, '.beecodeai', 'init.sh'),
      '#!/bin/bash\ntouch .beecodeai/init-ran',
    )
    chmodSync(path.join(workDir, '.beecodeai', 'init.sh'), 0o755)
    execSync('git add .', { cwd: workDir })
    execSync('git commit -m "initial"', { cwd: workDir })
    execSync(`git remote add origin ${originRepo}`, { cwd: workDir })
    execSync('git push origin HEAD:main', { cwd: workDir })

    const repoId = `test-prepare-${testCounter}`

    // 2. 第一次 cloneRepo 建立 cache（workdir1 有 init.sh）
    const workdir1 = path.join(tempBase, 'workdir1')
    mkdirSync(workdir1, { recursive: true })
    await cloneRepo(workdir1, { id: repoId, git_url: originRepo, branch: 'main' })

    // 3. 改 cache 的 origin 到无效 URL（file:///nonexistent）→ 下次 fetch 必失败
    const { getBeecodeaiDir } = await import('../../src/env-config.js')
    const cachePath = path.join(getBeecodeaiDir(), '.cache', repoId)
    execSync('git remote set-url origin file:///nonexistent', { cwd: cachePath })

    // 4. 第二次 prepareWorkdirForAgent → cloneRepo 返回 warning + workdir2 有 .git + init.sh
    const workdir2 = path.join(tempBase, 'workdir2')
    mkdirSync(workdir2, { recursive: true })
    await prepareWorkdirForAgent(
      workdir2,
      { id: repoId, git_url: originRepo, branch: 'main', allow_init_script: true },
      'agent-1',
      'task-1',
    )

    // 5. 断言 init.sh 执行了：workdir2/.beecodeai/init-ran 存在
    expect(existsSync(path.join(workdir2, '.beecodeai', 'init-ran'))).toBe(true)
  })

  it('workdir 没有 .git 时不应执行 init.sh', async () => {
    // 模拟场景：cloneRepo 失败，workdir 没有 .git
    const workdir = path.join(tempBase, 'test-fail')
    mkdirSync(workdir, { recursive: true })

    // 调用 prepareWorkdirForAgent
    // cloneRepo 会失败（无效的 git_url）
    // runInitScript 不应执行（因为 workdir 没有 .git）
    const errors = await prepareWorkdirForAgent(
      workdir,
      {
        id: `test-prepare-${testCounter}`,
        git_url: 'https://invalid-url-that-does-not-exist.git',
        branch: 'main',
      },
      'agent-1',
      'task-1',
    )

    // 应该有错误（clone 失败）
    expect(errors.length).toBeGreaterThan(0)
    expect(errors[0]).toContain('git clone')
  })
})

describe('prepareWorkdir', () => {
  const tempBase = mkdtempSync(path.join(tmpdir(), 'beecodeai-prepare-test-'))
  const fakeHome = path.join(tempBase, 'fake-home')

  beforeEach(() => {
    process.env.HOME = fakeHome
  })

  afterEach(() => {
    delete process.env.HOME
  })

  it('创建工作目录并返回路径', () => {
    const workdir = prepareWorkdir('agent-1', 'task-1')
    expect(existsSync(workdir)).toBe(true)
    expect(path.isAbsolute(workdir)).toBe(true)
  })

  it('返回的路径包含 agentId 和 taskId', () => {
    const workdir = prepareWorkdir('agent-1', 'task-1')
    expect(workdir).toContain('agent-1')
    expect(workdir).toContain('task-1')
  })

  afterAll(() => {
    rmSync(tempBase, { recursive: true, force: true })
  })
})

describe('ensureSessionOpen provider resolution', () => {
  // 验证 ensureSessionOpen 从 agent.provider_id 解析 provider env/model 的逻辑：
  //  - provider_id 为空时抛错
  //  - provider 在 ccc.json 不存在时抛错

  beforeEach(() => {
    vi.resetModules()
    vi.mocked(getSessionInfo).mockReset()
  })

  it('throws when agent has no provider_id configured', async () => {
    vi.doMock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))
    vi.doMock('../../src/db/sessions.js', () => ({
      getSession: vi.fn(() => ({
        id: 's1',
        task_id: 'repo1_1',
        agent_id: 'agent-no-provider',
        workdir: '/tmp/wd',
        status: 'created',
        opened: false,
        last_consumed_event_id: 0,
        created_at: 0,
        ended_at: null,
      })),
      updateSessionOpened: vi.fn(),
      getLastConsumedEventId: vi.fn(() => 0),
    }))
    vi.doMock('../../src/db/agents.js', () => ({
      getAgent: vi.fn(() => ({
        id: 'agent-no-provider',
        display_name: 'Test',
        provider_id: '', // ← 空 provider_id
        description: '',
        created_at: 0,
        updated_at: 0,
      })),
    }))
    vi.doMock('../../src/db/tasks.js', () => ({
      getTask: vi.fn(() => ({
        id: 'repo1_1',
        num: 1,
        repo_id: 'repo1',
        title: 'Test',
        status: 'open',

        agent_ids: [],
        last_event_id: 0,
        related_ids: [],
        created_at: 0,
        updated_at: 0,
        closed_at: null,
      })),
    }))
    vi.doMock('../../src/db/repos.js', () => ({
      getRepo: vi.fn(() => ({
        id: 'repo1',
        git_url: null,
        branch: 'main',
        description: '',
        created_at: 0,
        updated_at: 0,
      })),
    }))
    vi.doMock('../../src/handlers/task-event.js', () => ({
      listTaskEvents: vi.fn(() => []),
    }))

    const { ensureSessionOpen } = await import('../../src/services/session-lifecycle')
    const fakeRegistry = {
      get: vi.fn(() => ({ status: 'preparing' }) as never),
      openSession: vi.fn(),
      registerPlaceholder: vi.fn(),
    }

    await expect(ensureSessionOpen(fakeRegistry as any, 's1')).rejects.toThrow(/未配置 provider_id/)
  })

  it('throws when provider_id not found in ccc.json', async () => {
    vi.doMock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))
    vi.doMock('../../src/db/sessions.js', () => ({
      getSession: vi.fn(() => ({
        id: 's1',
        task_id: 'repo1_1',
        agent_id: 'agent-bad-provider',
        workdir: '/tmp/wd',
        status: 'created',
        opened: false,
        last_consumed_event_id: 0,
        created_at: 0,
        ended_at: null,
      })),
      updateSessionOpened: vi.fn(),
      getLastConsumedEventId: vi.fn(() => 0),
    }))
    vi.doMock('../../src/db/agents.js', () => ({
      getAgent: vi.fn(() => ({
        id: 'agent-bad-provider',
        display_name: 'Test',
        provider_id: 'nonexistent-provider', // ← ccc.json 里没有
        description: '',
        created_at: 0,
        updated_at: 0,
      })),
    }))
    vi.doMock('../../src/db/tasks.js', () => ({
      getTask: vi.fn(() => ({
        id: 'repo1_1',
        num: 1,
        repo_id: 'repo1',
        title: 'Test',
        status: 'open',

        agent_ids: [],
        last_event_id: 0,
        related_ids: [],
        created_at: 0,
        updated_at: 0,
        closed_at: null,
      })),
    }))
    vi.doMock('../../src/db/repos.js', () => ({
      getRepo: vi.fn(() => ({
        id: 'repo1',
        git_url: null,
        branch: 'main',
        description: '',
        created_at: 0,
        updated_at: 0,
      })),
    }))
    vi.doMock('../../src/handlers/task-event.js', () => ({
      listTaskEvents: vi.fn(() => []),
    }))
    vi.doMock('../../src/db/model-providers.js', () => ({
      getModelProvider: vi.fn((_db: unknown, id: string) => {
        if (id === 'glm5') {
          return { id: 'glm5', env: { ANTHROPIC_MODEL: 'glm-5' }, created_at: 0, updated_at: 0 }
        }
        return undefined
      }),
    }))

    const { ensureSessionOpen } = await import('../../src/services/session-lifecycle')
    const fakeRegistry = {
      get: vi.fn(() => ({ status: 'preparing' }) as never),
      openSession: vi.fn(),
      registerPlaceholder: vi.fn(),
    }

    await expect(ensureSessionOpen(fakeRegistry as any, 's1')).rejects.toThrow(
      /Provider "nonexistent-provider" 不存在/,
    )
  })
})

describe('startAgentAsync: 失败时不重复调 markSessionFailed', () => {
  const mockMarkSessionFailed = vi.fn()
  const mockEnsureSessionOpen = vi.fn()

  beforeEach(async () => {
    vi.resetModules()
    mockMarkSessionFailed.mockReset()
    mockEnsureSessionOpen.mockReset()

    vi.doMock('../../src/services/session-lifecycle.js', () => ({
      ensureSessionOpen: mockEnsureSessionOpen,
      markSessionFailed: mockMarkSessionFailed,
    }))
    vi.doMock('../../src/services/workdir.js', () => ({
      prepareLocalPath: vi.fn(() => ({ workdir: '/tmp/w', error: null })),
      prepareWorkdir: vi.fn(() => '/tmp/w'),
      prepareWorkdirForAgent: vi.fn().mockResolvedValue([]),
      ensureAgentCwd: vi.fn(() => ({ warning: null })),
      resolveSubdir: vi.fn((root: string) => root),
    }))
    vi.doMock('../../src/db/database.js', () => ({
      getDatabase: vi.fn(() => ({})),
    }))
    vi.doMock('../../src/db/sessions.js', () => ({
      updateSessionWorkdir: vi.fn(),
      listSessions: vi.fn(() => []),
      createSession: vi.fn(),
      getSession: vi.fn(),
    }))
    vi.doMock('../../src/db/agents.js', () => ({
      getAgent: vi.fn(),
    }))
    vi.doMock('../../src/db/repos.js', () => ({
      getRepo: vi.fn(),
    }))
    vi.doMock('../../src/db/tasks.js', () => ({
      getTask: vi.fn(),
    }))
    vi.doMock('../../src/handlers/task-event.js', () => ({
      handleTaskEvent: vi.fn(),
    }))
    vi.doMock('../../src/handlers/broadcast.js', () => ({
      broadcastSessionCreated: vi.fn(),
    }))
    vi.doMock('../../src/services/session-status.js', () => ({
      toSessionRowOut: vi.fn(() => ({})),
    }))
  })

  it('ensureSessionOpen reject 后不调 markSessionFailed（内层已负责）', async () => {
    mockEnsureSessionOpen.mockRejectedValue(new Error('CODEBUDDY_API_KEY is required'))

    const { startAgentAsync } = await import('../../src/services/session-service.js')

    const fakeRepo = {
      id: 'repo-1',
      repo_type: 'git',
      git_url: 'https://example.com/repo.git',
      branch: 'main',
      description: null,
      subdirectory: null,
      local_path: null,
      allow_init_script: false,
      created_at: 0,
      updated_at: 0,
    }

    await startAgentAsync(
      { get: vi.fn(() => undefined), registerPlaceholder: vi.fn() } as any,
      'session-1',
      '/tmp/clone-root',
      '/tmp/clone-root',
      fakeRepo as any,
      'agent-1',
      'task-1',
    )

    // 等待异步完成
    await new Promise((r) => setTimeout(r, 10))

    expect(mockEnsureSessionOpen).toHaveBeenCalled()
    // 关键断言：外层不应再调 markSessionFailed
    expect(mockMarkSessionFailed).not.toHaveBeenCalled()
  })
})

// ─── startAgentAsync: repo_type='test' skips clone/init ────────────────

describe('startAgentAsync — repo_type=test', () => {
  const mockEnsureSessionOpen = vi.fn()

  beforeEach(async () => {
    vi.resetModules()
    mockEnsureSessionOpen.mockReset()
    mockEnsureSessionOpen.mockResolvedValue(undefined)

    vi.doMock('../../src/services/session-lifecycle.js', () => ({
      ensureSessionOpen: mockEnsureSessionOpen,
      markSessionFailed: vi.fn(),
      computeSdkResume: vi.fn().mockResolvedValue(false),
      createRuntimeSession: vi.fn(),
    }))
    vi.doMock('../../src/services/workdir.js', () => ({
      prepareLocalPath: vi.fn(() => ({ workdir: '/tmp/w', error: null })),
      prepareWorkdir: vi.fn(() => '/tmp/w'),
      prepareWorkdirForAgent: vi.fn().mockResolvedValue([]),
      ensureAgentCwd: vi.fn(() => ({ warning: null })),
      resolveSubdir: vi.fn((root: string) => root),
    }))
    vi.doMock('../../src/db/database.js', () => ({
      getDatabase: vi.fn(() => ({})),
    }))
    vi.doMock('../../src/db/sessions.js', () => ({
      updateSessionWorkdir: vi.fn(),
      listSessions: vi.fn(() => []),
      createSession: vi.fn(),
      getSession: vi.fn(),
    }))
    vi.doMock('../../src/db/agents.js', () => ({
      getAgent: vi.fn(),
    }))
    vi.doMock('../../src/db/repos.js', () => ({
      getRepo: vi.fn(),
    }))
    vi.doMock('../../src/db/tasks.js', () => ({
      getTask: vi.fn(),
    }))
    vi.doMock('../../src/handlers/task-event.js', () => ({
      handleTaskEvent: vi.fn(),
    }))
    vi.doMock('../../src/handlers/broadcast.js', () => ({
      broadcastSessionCreated: vi.fn(),
    }))
    vi.doMock('../../src/services/session-status.js', () => ({
      toSessionRowOut: vi.fn(() => ({})),
    }))
  })

  it('test branch skips clone/init and calls ensureSessionOpen', async () => {
    // 使用 vi.doMock 的工作区模块来 spy
    const workdirMod = await import('../../src/services/workdir.js')
    const pfaSpy = vi.mocked(workdirMod.prepareWorkdirForAgent)

    const { startAgentAsync } = await import('../../src/services/session-service.js')

    const repo = {
      id: '__system_test__',
      repo_type: 'test',
      git_url: null,
      branch: 'main',
      description: null,
      subdirectory: null,
      local_path: null,
      allow_init_script: false,
      created_at: 0,
      updated_at: 0,
    }

    await startAgentAsync(
      { get: vi.fn(() => undefined), registerPlaceholder: vi.fn() } as any,
      's-test',
      '/tmp/wd',
      '/tmp/wd',
      repo,
      'a1',
      't1',
    )

    // test 分支不调 prepareWorkdirForAgent（clone + init.sh）
    expect(pfaSpy).not.toHaveBeenCalled()
    // pipeline 走到了 ensureSessionOpen
    expect(mockEnsureSessionOpen).toHaveBeenCalled()
  })
})
