/**
 * buildAgentSdkOptions 基础选项 + SDK 标志 + stderr 测试
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  findClaudeCodePath: vi.fn().mockResolvedValue('/usr/bin/claude'),
  spawn: vi.fn(() => ({})),
}))
vi.mock('../../../src/runtime/claude/path.js', () => ({
  findClaudeCodePath: mocks.findClaudeCodePath,
}))
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: mocks.spawn,
}))

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()
  return {
    ...actual,
    getSessionInfo: vi.fn(),
  }
})

import { buildAgentSdkOptions, DEFAULT_DISABLED_TOOLS } from '../../../src/runtime/claude/options'

describe('buildAgentSdkOptions basic options', () => {
  beforeEach(() => {
    mocks.findClaudeCodePath.mockResolvedValue('/usr/bin/claude')
    mocks.spawn.mockClear()
  })

  it('runs a Windows npm command shim through ComSpec', async () => {
    mocks.findClaudeCodePath.mockResolvedValue(
      'C:\\Users\\tester\\AppData\\Roaming\\npm\\claude.cmd',
    )
    const opts = await buildAgentSdkOptions(
      'C:\\workspace',
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        PATH: 'C:\\Users\\tester\\AppData\\Roaming\\npm',
        ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      },
    )

    expect(opts.spawnClaudeCodeProcess).toBeTypeOf('function')
    opts.spawnClaudeCodeProcess?.({
      command: 'C:\\Users\\tester\\AppData\\Roaming\\npm\\claude.cmd',
      args: ['--output-format', 'stream-json'],
      cwd: 'C:\\workspace',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      signal: new AbortController().signal,
    })
    expect(mocks.spawn).toHaveBeenCalledWith(
      'C:\\Windows\\System32\\cmd.exe',
      [
        '/d',
        '/s',
        '/c',
        'C:\\Users\\tester\\AppData\\Roaming\\npm\\claude.cmd',
        '--output-format',
        'stream-json',
      ],
      expect.objectContaining({ cwd: 'C:\\workspace' }),
    )
  })

  it('appends the static system prompt without dynamic memory', async () => {
    const opts = await buildAgentSdkOptions('/tmp/workdir', false, {
      agent: { id: 'a1', displayName: 'A1', description: null },
      repo: {
        id: 'r1',
        repoType: 'local_path',
        gitUrl: null,
        branch: 'main',
        description: null,
        subdirectory: null,
        localPath: '/tmp/workdir',
      },
      taskId: 1013,
      agentMemory:
        '<memory_scope><memory id="8" maintainedBy="agent">verified lesson</memory></memory_scope>',
    })

    expect(opts.systemPrompt).toMatchObject({ type: 'preset', preset: 'claude_code' })
    const append = (opts.systemPrompt as { append: string }).append
    expect(append).toContain('BeeCodeAI 系统规则')
    expect(append).not.toContain('<memory id="8"')
    expect(append).not.toContain('{{')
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
})

describe('buildAgentSdkOptions SDK flags', () => {
  it('loads project settings without user or local settings', async () => {
    const opts = await buildAgentSdkOptions('/tmp/workdir', false)
    expect(opts.settingSources).toEqual(['project'])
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

describe('buildAgentSdkOptions stderr hook', () => {
  it('attaches stderr callback to options', async () => {
    const opts = await buildAgentSdkOptions('/tmp/workdir', false)
    expect(typeof opts.stderr).toBe('function')
  })

  it('writes each stderr line to console.error with [sdk:stderr session=X] prefix', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const opts = await buildAgentSdkOptions('/tmp/workdir', false, undefined, undefined, 'sid-1')
      opts.stderr!('line 1\nline 2\n')
      expect(errSpy).toHaveBeenCalledWith('[sdk:stderr session=sid-1] line 1')
      expect(errSpy).toHaveBeenCalledWith('[sdk:stderr session=sid-1] line 2')
    } finally {
      errSpy.mockRestore()
    }
  })

  it('redacts every configured provider value from SDK stderr', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const opts = await buildAgentSdkOptions('/tmp/workdir', false, undefined, {
        env: {
          ANTHROPIC_BASE_URL: 'https://provider.example.test',
          ANTHROPIC_MODEL: 'private-model-name',
          ANTHROPIC_AUTH_TOKEN: 'provider-secret',
        },
      })
      opts.stderr!(
        'request to https://provider.example.test rejected private-model-name with provider-secret',
      )
      expect(errSpy).toHaveBeenCalledWith(
        '[sdk:stderr session=unknown] request to [REDACTED] rejected [REDACTED] with [REDACTED]',
      )
    } finally {
      errSpy.mockRestore()
    }
  })

  it('handles stderr chunk without trailing newline', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const opts = await buildAgentSdkOptions('/tmp/workdir', false, undefined, undefined, 'sid-2')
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
      const opts = await buildAgentSdkOptions('/tmp/workdir', false, undefined, undefined, 'sid-3')
      opts.stderr!('real line\n\n\n')
      expect(errSpy).toHaveBeenCalledTimes(1)
      expect(errSpy).toHaveBeenCalledWith('[sdk:stderr session=sid-3] real line')
    } finally {
      errSpy.mockRestore()
    }
  })
})
