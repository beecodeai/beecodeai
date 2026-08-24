/**
 * opencode-server 单元测试 — buildOpencodeProviderFromEnv + createPerSessionServer spawn 层
 */

import { EventEmitter } from 'node:events'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildOpencodeProviderFromEnv,
  buildRuntimeSpawnInvocation,
} from '../../src/services/opencode-server'

// ─── spawn mock helpers（factory 层 onSpawn 测试用）─────────────────────

const procKillMock = vi.fn()
const { mockSpawn } = vi.hoisted(() => ({
  mockSpawn: vi.fn(),
}))

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  return { ...actual, spawn: mockSpawn }
})

function makeFakeProc(pid?: number) {
  const proc = new EventEmitter() as Record<string, unknown>
  const stdout = new EventEmitter()
  const stderr = new EventEmitter()
  proc.pid = pid
  proc.stdout = stdout
  proc.stderr = stderr
  proc.kill = procKillMock
  return { proc, stdout, stderr }
}

function makeProviders() {
  return [
    {
      providerId: 462068,
      apiKey: 'sk-test',
      baseURL: 'https://api.test.com',
      modelID: 'model',
      format: 'anthropic' as const,
    },
  ]
}

describe('buildOpencodeProviderFromEnv', () => {
  it('Anthropic env → 返回单 provider 配置', () => {
    const result = buildOpencodeProviderFromEnv(462068, {
      ANTHROPIC_AUTH_TOKEN: 'sk-anthro',
      ANTHROPIC_BASE_URL: 'https://api.anthropic.example.com',
      ANTHROPIC_MODEL: 'mimo-v2.5-pro[1m]',
    })

    expect(result).toEqual({
      providerId: 462068,
      apiKey: 'sk-anthro',
      baseURL: 'https://api.anthropic.example.com',
      modelID: 'mimo-v2.5-pro',
      format: 'anthropic',
    })
  })

  it('Anthropic 无 baseURL → 不构造 provider', () => {
    const result = buildOpencodeProviderFromEnv(322058, {
      ANTHROPIC_AUTH_TOKEN: 'sk-test',
      ANTHROPIC_MODEL: 'model[1m]',
    })

    expect(result).toBeUndefined()
  })

  it('OpenAI env → 返回单 provider 配置', () => {
    const result = buildOpencodeProviderFromEnv(879680, {
      OPENAI_API_KEY: 'sk-openai',
      OPENAI_BASE_URL: 'https://api.openai.example.com/v1',
      OPENAI_MODEL: 'gpt-5.5',
    })

    expect(result).toEqual({
      providerId: 879680,
      apiKey: 'sk-openai',
      baseURL: 'https://api.openai.example.com/v1',
      modelID: 'gpt-5.5',
      format: 'openai',
    })
  })

  it('OpenAI 无 baseURL → 不构造 provider', () => {
    const result = buildOpencodeProviderFromEnv('p4', {
      OPENAI_API_KEY: 'sk-openai',
      OPENAI_MODEL: 'model',
    })

    expect(result).toBeUndefined()
  })

  it('Anthropic 优先于 OpenAI', () => {
    const result = buildOpencodeProviderFromEnv('p5', {
      ANTHROPIC_AUTH_TOKEN: 'anthro-key',
      ANTHROPIC_BASE_URL: 'https://anthropic.test/v1',
      ANTHROPIC_MODEL: 'anthro-model[1m]',
      OPENAI_API_KEY: 'openai-key',
      OPENAI_BASE_URL: 'https://openai.test/v1',
      OPENAI_MODEL: 'openai-model',
    })

    expect(result?.format).toBe('anthropic')
    expect(result?.modelID).toBe('anthro-model')
  })

  it('无有效 key → 返回 undefined', () => {
    const result = buildOpencodeProviderFromEnv('p6', {})
    expect(result).toBeUndefined()
  })

  it('只有 key 无 model → 返回 undefined', () => {
    const result = buildOpencodeProviderFromEnv('p7', { ANTHROPIC_AUTH_TOKEN: 'sk' })
    expect(result).toBeUndefined()
  })

  it('[128k] 后缀 → 剥离正确', () => {
    const result = buildOpencodeProviderFromEnv('p8', {
      ANTHROPIC_AUTH_TOKEN: 'sk',
      ANTHROPIC_BASE_URL: 'https://api.example.com',
      ANTHROPIC_MODEL: 'deepseek-v4-pro[128k]',
    })
    expect(result?.modelID).toBe('deepseek-v4-pro')
  })

  it('trim baseURL/apiKey 首尾空格', () => {
    const result = buildOpencodeProviderFromEnv('p9', {
      ANTHROPIC_AUTH_TOKEN: ' sk ',
      ANTHROPIC_BASE_URL: ' https://api.example.com ',
      ANTHROPIC_MODEL: 'model[1m]',
    })
    expect(result?.apiKey).toBe('sk')
    expect(result?.baseURL).toBe('https://api.example.com')
  })

  it('OpenAI trim baseURL/apiKey 首尾空格', () => {
    const result = buildOpencodeProviderFromEnv('p10', {
      OPENAI_API_KEY: ' sk-openai ',
      OPENAI_BASE_URL: ' https://api.openai.com/v1 ',
      OPENAI_MODEL: 'gpt-5.5',
    })
    expect(result?.apiKey).toBe('sk-openai')
    expect(result?.baseURL).toBe('https://api.openai.com/v1')
  })
})

describe('buildRuntimeSpawnInvocation', () => {
  it('runs Windows command shims through ComSpec', () => {
    expect(
      buildRuntimeSpawnInvocation(
        'C:\\Users\\tester\\AppData\\Roaming\\npm\\mimo.cmd',
        ['serve', '--port=0'],
        {
          platform: 'win32',
          env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
        },
      ),
    ).toEqual({
      executable: 'C:\\Windows\\System32\\cmd.exe',
      args: [
        '/d',
        '/s',
        '/c',
        'C:\\Users\\tester\\AppData\\Roaming\\npm\\mimo.cmd',
        'serve',
        '--port=0',
      ],
    })
  })
})

// ─── createPerSessionServer spawn 层 — onSpawn 提前 attach ─────────────

const OPENCODE_EXECUTABLE = '/home/user/.local/bin/opencode'
const MIMO_EXECUTABLE = '/home/user/.local/bin/mimo'

describe('createPerSessionServer — onSpawn (early attach)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSpawn.mockReset()
    procKillMock.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  // 延迟导入 createPerSessionServer，确保在 mock 设置后加载
  async function importCreatePerSessionServer() {
    const mod = await import('../../src/services/opencode-server')
    return mod.createPerSessionServer
  }

  describe('opencode 路径', () => {
    it('spawns the server in the session workdir', async () => {
      const createPerSessionServer = await importCreatePerSessionServer()
      const { proc } = makeFakeProc(12345)
      mockSpawn.mockReturnValue(proc)

      void createPerSessionServer('opencode', makeProviders(), {
        executable: OPENCODE_EXECUTABLE,
        cwd: '/workspace/session-a',
      })

      expect(mockSpawn).toHaveBeenCalledWith(
        OPENCODE_EXECUTABLE,
        expect.any(Array),
        expect.objectContaining({ cwd: '/workspace/session-a' }),
      )
    })

    it('onSpawn 在 spawn 后立即被调用（早于 ready）', async () => {
      const createPerSessionServer = await importCreatePerSessionServer()
      const { proc, stdout } = makeFakeProc(12345)
      mockSpawn.mockReturnValue(proc)
      const onSpawn = vi.fn().mockResolvedValue(undefined)

      const promise = createPerSessionServer('opencode', makeProviders(), {
        executable: OPENCODE_EXECUTABLE,
        onSpawn,
      })

      // onSpawn 在 createPerSessionServer 同步执行体内被调用（spawn 后立即）
      expect(onSpawn).toHaveBeenCalledTimes(1)
      expect(onSpawn).toHaveBeenCalledWith(12345)

      // 触发 ready
      stdout.emit('data', Buffer.from('opencode server listening on http://127.0.0.1:1234\n'))

      const result = await promise
      expect(result.url).toBe('http://127.0.0.1:1234')
      expect(result.pid).toBe(12345)
    })

    it('onSpawn reject → fail-closed：kill 进程 + reject', async () => {
      const createPerSessionServer = await importCreatePerSessionServer()
      const { proc } = makeFakeProc(12345)
      mockSpawn.mockReturnValue(proc)
      const onSpawn = vi.fn().mockRejectedValue(new Error('EACCES cgroup.procs'))

      const promise = createPerSessionServer('opencode', makeProviders(), {
        executable: OPENCODE_EXECUTABLE,
        onSpawn,
      })

      await expect(promise).rejects.toThrow(
        'Failed to attach PID 12345 to resource scope: EACCES cgroup.procs',
      )
      expect(procKillMock).toHaveBeenCalled()
    })

    it('pid=undefined + onSpawn → fail-closed：kill + reject（不进 ready）', async () => {
      const createPerSessionServer = await importCreatePerSessionServer()
      const { proc } = makeFakeProc(undefined)
      mockSpawn.mockReturnValue(proc)
      const onSpawn = vi.fn()

      const promise = createPerSessionServer('opencode', makeProviders(), {
        executable: OPENCODE_EXECUTABLE,
        onSpawn,
      })

      await expect(promise).rejects.toThrow('PID missing')
      expect(onSpawn).not.toHaveBeenCalled()
      expect(procKillMock).toHaveBeenCalled()
    })

    it('无 onSpawn → 行为不变，正常 resolve（向后兼容）', async () => {
      const createPerSessionServer = await importCreatePerSessionServer()
      const { proc, stdout } = makeFakeProc(12345)
      mockSpawn.mockReturnValue(proc)

      const promise = createPerSessionServer('opencode', makeProviders(), {
        executable: OPENCODE_EXECUTABLE,
      })

      stdout.emit('data', Buffer.from('opencode server listening on http://127.0.0.1:1234\n'))

      const result = await promise
      expect(result.url).toBe('http://127.0.0.1:1234')
      expect(result.pid).toBe(12345)
    })

    it('ready 后订阅前已退出 → onExit 异步回放退出事实', async () => {
      const createPerSessionServer = await importCreatePerSessionServer()
      const { proc, stdout } = makeFakeProc(12345)
      mockSpawn.mockReturnValue(proc)

      const promise = createPerSessionServer('opencode', makeProviders(), {
        executable: OPENCODE_EXECUTABLE,
      })
      stdout.emit('data', Buffer.from('opencode server listening on http://127.0.0.1:1234\n'))
      const result = await promise
      proc.exitCode = 1
      proc.signalCode = 'SIGKILL'
      proc.emit('exit', 1, 'SIGKILL')
      const onExit = vi.fn()

      result.onExit?.(onExit)
      expect(onExit).not.toHaveBeenCalled()
      await Promise.resolve()

      expect(onExit).toHaveBeenCalledOnce()
      expect(onExit).toHaveBeenCalledWith(1, 'SIGKILL')
    })

    it('进程在 ready 前退出 → reject + kill', async () => {
      const createPerSessionServer = await importCreatePerSessionServer()
      const { proc } = makeFakeProc(12345)
      mockSpawn.mockReturnValue(proc)

      const promise = createPerSessionServer('opencode', makeProviders(), {
        executable: OPENCODE_EXECUTABLE,
      })

      proc.emit('exit', 1)

      await expect(promise).rejects.toThrow('exited with code 1')
    })
  })

  describe('mimo 路径', () => {
    it('spawns the V1 server in the session workdir', async () => {
      const createPerSessionServer = await importCreatePerSessionServer()
      const { proc } = makeFakeProc(12345)
      mockSpawn.mockReturnValue(proc)

      void createPerSessionServer('mimo', makeProviders(), {
        executable: MIMO_EXECUTABLE,
        cwd: '/workspace/session-a',
      })

      expect(mockSpawn).toHaveBeenCalledWith(
        MIMO_EXECUTABLE,
        expect.any(Array),
        expect.objectContaining({ cwd: '/workspace/session-a', detached: true }),
      )
    })

    it('keeps the Windows command shim inside the native host Job', async () => {
      const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
      const createPerSessionServer = await importCreatePerSessionServer()
      const { proc } = makeFakeProc(12345)
      mockSpawn.mockReturnValue(proc)

      void createPerSessionServer('mimo', makeProviders(), {
        executable: 'C:\\Users\\tester\\AppData\\Roaming\\npm\\mimo.cmd',
        cwd: 'C:\\workspace\\session-a',
      })

      expect(mockSpawn).toHaveBeenCalledWith(
        'cmd.exe',
        expect.any(Array),
        expect.objectContaining({ cwd: 'C:\\workspace\\session-a', detached: false }),
      )
      platform.mockRestore()
    })

    it('terminates the whole MiMo process group on close', async () => {
      vi.useFakeTimers()
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }))
      const killGroup = vi.spyOn(process, 'kill').mockReturnValue(true)
      const createPerSessionServer = await importCreatePerSessionServer()
      const { proc, stdout } = makeFakeProc(12345)
      mockSpawn.mockReturnValue(proc)

      const promise = createPerSessionServer('mimo', makeProviders(), {
        executable: MIMO_EXECUTABLE,
      })
      stdout.emit('data', Buffer.from('mimocode server listening on http://127.0.0.1:1234\n'))
      await vi.advanceTimersByTimeAsync(500)
      const server = await promise

      server.close()

      expect(killGroup).toHaveBeenCalledWith(-12345, 'SIGTERM')
      killGroup.mockRestore()
    })

    it('terminates the Windows command shim directly on close', async () => {
      const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
      vi.useFakeTimers()
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }))
      const killGroup = vi.spyOn(process, 'kill')
      const createPerSessionServer = await importCreatePerSessionServer()
      const { proc, stdout } = makeFakeProc(12345)
      mockSpawn.mockReturnValue(proc)

      const promise = createPerSessionServer('mimo', makeProviders(), {
        executable: 'C:\\Users\\tester\\AppData\\Roaming\\npm\\mimo.cmd',
      })
      stdout.emit('data', Buffer.from('mimocode server listening on http://127.0.0.1:1234\n'))
      await vi.advanceTimersByTimeAsync(500)
      const server = await promise

      server.close()

      expect(procKillMock).toHaveBeenCalledWith('SIGTERM')
      expect(killGroup).not.toHaveBeenCalled()
      killGroup.mockRestore()
      platform.mockRestore()
    })

    it('onSpawn 在 spawn 后立即被调用', async () => {
      const createPerSessionServer = await importCreatePerSessionServer()
      const { proc } = makeFakeProc(12345)
      mockSpawn.mockReturnValue(proc)
      const onSpawn = vi.fn().mockResolvedValue(undefined)

      createPerSessionServer('mimo', makeProviders(), { executable: MIMO_EXECUTABLE, onSpawn })

      // onSpawn 在 createPerSessionServer 同步执行体内被调用
      expect(onSpawn).toHaveBeenCalledTimes(1)
      expect(onSpawn).toHaveBeenCalledWith(12345)
    })

    it('onSpawn reject → fail-closed', async () => {
      const killGroup = vi.spyOn(process, 'kill').mockReturnValue(true)
      const createPerSessionServer = await importCreatePerSessionServer()
      const { proc } = makeFakeProc(12345)
      mockSpawn.mockReturnValue(proc)
      const onSpawn = vi.fn().mockRejectedValue(new Error('EACCES'))

      const promise = createPerSessionServer('mimo', makeProviders(), {
        executable: MIMO_EXECUTABLE,
        onSpawn,
      })

      await expect(promise).rejects.toThrow('Failed to attach PID 12345')
      expect(killGroup).toHaveBeenCalledWith(-12345, 'SIGKILL')
      killGroup.mockRestore()
    })

    it('pid=undefined + onSpawn → fail-closed', async () => {
      const createPerSessionServer = await importCreatePerSessionServer()
      const { proc } = makeFakeProc(undefined)
      mockSpawn.mockReturnValue(proc)
      const onSpawn = vi.fn()

      const promise = createPerSessionServer('mimo', makeProviders(), {
        executable: MIMO_EXECUTABLE,
        onSpawn,
      })

      await expect(promise).rejects.toThrow('PID missing')
      expect(onSpawn).not.toHaveBeenCalled()
      expect(procKillMock).toHaveBeenCalled()
    })

    it('进程在 ready 前退出 → reject + kill', async () => {
      const createPerSessionServer = await importCreatePerSessionServer()
      const { proc } = makeFakeProc(12345)
      mockSpawn.mockReturnValue(proc)

      const promise = createPerSessionServer('mimo', makeProviders(), {
        executable: MIMO_EXECUTABLE,
      })

      proc.emit('exit', 1)

      await expect(promise).rejects.toThrow('exited with code 1')
    })
  })

  describe('MiMo V1 config 中 tools.question=false 验证', () => {
    it('buildConfig 输出包含 tools.question=false（检查 spawn env）', async () => {
      const createPerSessionServer = await importCreatePerSessionServer()
      const { proc, stdout } = makeFakeProc(12345)
      stdout.on = vi.fn() // suppress data listeners
      mockSpawn.mockReturnValue(proc)

      createPerSessionServer('mimo', makeProviders(), { executable: MIMO_EXECUTABLE })

      const spawnEnv = mockSpawn.mock.calls.at(-1)[2].env as Record<string, string>
      const configContent = JSON.parse(spawnEnv.MIMOCODE_CONFIG_CONTENT)
      expect(configContent.tools).toEqual({ question: false })
    })
  })
})

// ─── createV2ConfigDir: V2 config 中 question 工具禁用验证 ──────────────

const { v2ConfigBeecodeaiDir } = vi.hoisted(() => ({
  v2ConfigBeecodeaiDir: `${process.cwd()}/tmp/beecodeai-test-v2-config`,
}))

vi.mock('../../src/env-config', () => ({
  getBeecodeaiDir: () => v2ConfigBeecodeaiDir,
}))

describe('createV2ConfigDir', () => {
  const sessionId = 545974

  beforeEach(async () => {
    const { mkdirSync } = await import('node:fs')
    mkdirSync(join(v2ConfigBeecodeaiDir, 'opencode-v2-configs'), { recursive: true })
  })

  afterEach(() => {
    try {
      rmSync(v2ConfigBeecodeaiDir, { recursive: true, force: true })
    } catch {
      // best-effort
    }
  })

  it('生成的 opencode.json 同时允许无人值守工具执行并禁用 question', async () => {
    const { createV2ConfigDir } = await import('../../src/services/opencode-server')

    const providers = [
      {
        providerId: 753370,
        apiKey: 'sk-test',
        baseURL: 'https://api.test.com',
        modelID: 'test-model',
        format: 'anthropic' as const,
      },
    ]

    const configDir = createV2ConfigDir(
      join(v2ConfigBeecodeaiDir, 'opencode-v2-configs', String(sessionId)),
      providers,
      'test system prompt',
    )
    const configPath = join(configDir, 'opencode.json')
    const config = JSON.parse(readFileSync(configPath, 'utf-8'))

    const agentKey = Object.keys(config.agent)[0]
    const agentConfig = config.agent[agentKey]

    // daemon 无 UI：工具必须自动执行；同时 question 必须完全不可用。
    expect(agentConfig.permission).toEqual({ '*': 'allow', question: 'deny' })
    expect(agentConfig.tools).toEqual({ question: false })
  })

  it('生成的 opencode.json 中 agent 配置包含 system prompt', async () => {
    const { createV2ConfigDir } = await import('../../src/services/opencode-server')

    const providers = [
      {
        providerId: 753370,
        apiKey: 'sk-test',
        baseURL: 'https://api.test.com',
        modelID: 'test-model',
        format: 'anthropic' as const,
      },
    ]

    const prompt = 'test system prompt content'
    const configDir = createV2ConfigDir(
      join(v2ConfigBeecodeaiDir, 'opencode-v2-configs', `${sessionId}-2`),
      providers,
      prompt,
    )
    const configPath = join(configDir, 'opencode.json')
    const config = JSON.parse(readFileSync(configPath, 'utf-8'))

    const agentKey = Object.keys(config.agent)[0]
    expect(config.agent[agentKey].prompt).toBe(prompt)
  })

  it('无 systemPrompt 时 agent 不包含 prompt 字段', async () => {
    const { createV2ConfigDir } = await import('../../src/services/opencode-server')

    const providers = [
      {
        providerId: 753370,
        apiKey: 'sk-test',
        baseURL: 'https://api.test.com',
        modelID: 'test-model',
        format: 'anthropic' as const,
      },
    ]

    const configDir = createV2ConfigDir(
      join(v2ConfigBeecodeaiDir, 'opencode-v2-configs', `${sessionId}-3`),
      providers,
      undefined,
    )
    const configPath = join(configDir, 'opencode.json')
    const config = JSON.parse(readFileSync(configPath, 'utf-8'))

    const agentKey = Object.keys(config.agent)[0]
    expect(config.agent[agentKey].prompt).toBeUndefined()
  })
})
