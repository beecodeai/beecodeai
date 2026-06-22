/**
 * assertAgentId 测试 — 验证 BEECODEAI_AGENT_ID 环境变量强制检查
 *
 * CLI 是 Agent 专用工具，所有非 daemon 运维命令必须设置 BEECODEAI_AGENT_ID。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

describe('assertAgentId', () => {
  beforeEach(() => {
    delete process.env.BEECODEAI_AGENT_ID
    vi.resetModules()
  })

  afterEach(() => {
    delete process.env.BEECODEAI_AGENT_ID
    vi.restoreAllMocks()
  })

  it('设置 BEECODEAI_AGENT_ID 时不退出', async () => {
    process.env.BEECODEAI_AGENT_ID = 'claude-dev'
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: number) => {
      throw new Error(`process.exit(${code})`)
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const { assertAgentId } = await import('../../src/cli/shared.js')
    assertAgentId()

    expect(exitSpy).not.toHaveBeenCalled()
    errorSpy.mockRestore()
    exitSpy.mockRestore()
  })

  it('未设置 BEECODEAI_AGENT_ID 时退出码 1', async () => {
    delete process.env.BEECODEAI_AGENT_ID
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: number) => {
      throw new Error(`process.exit(${code})`)
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const { assertAgentId } = await import('../../src/cli/shared.js')
    expect(() => assertAgentId()).toThrow(/process\.exit\(1\)/)
    expect(exitSpy).toHaveBeenCalledWith(1)

    errorSpy.mockRestore()
    exitSpy.mockRestore()
  })

  it('空字符串视为未设置', async () => {
    process.env.BEECODEAI_AGENT_ID = ''
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: number) => {
      throw new Error(`process.exit(${code})`)
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const { assertAgentId } = await import('../../src/cli/shared.js')
    expect(() => assertAgentId()).toThrow(/process\.exit\(1\)/)
    exitSpy.mockRestore()
  })

  it('未设置时打印错误信息和提示', async () => {
    delete process.env.BEECODEAI_AGENT_ID
    vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('exit')
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const { assertAgentId } = await import('../../src/cli/shared.js')
    try {
      assertAgentId()
    } catch {
      // 忽略 process.exit throw
    }

    const calls = errorSpy.mock.calls.flat().join('\n')
    expect(calls).toMatch(/BEECODEAI_AGENT_ID/)
    expect(calls).toMatch(/agent/i)
    errorSpy.mockRestore()
  })
})

describe('isDaemonOpsCommand', () => {
  it('识别 daemon run/install/uninstall/start/stop/restart/status/logs', async () => {
    const { isDaemonOpsCommand } = await import('../../src/cli/shared.js')
    expect(isDaemonOpsCommand('daemon run')).toBe(true)
    expect(isDaemonOpsCommand('daemon install')).toBe(true)
    expect(isDaemonOpsCommand('daemon status')).toBe(true)
    expect(isDaemonOpsCommand('daemon logs')).toBe(true)
  })

  it('daemon 子命令的 help 不算运维命令', async () => {
    const { isDaemonOpsCommand } = await import('../../src/cli/shared.js')
    expect(isDaemonOpsCommand('daemon')).toBe(false)
    expect(isDaemonOpsCommand('daemon --help')).toBe(false)
  })

  it('非 daemon 命令不算运维命令', async () => {
    const { isDaemonOpsCommand } = await import('../../src/cli/shared.js')
    expect(isDaemonOpsCommand('task list')).toBe(false)
    expect(isDaemonOpsCommand('agent get')).toBe(false)
    expect(isDaemonOpsCommand('config get')).toBe(false)
    expect(isDaemonOpsCommand('')).toBe(false)
  })
})
