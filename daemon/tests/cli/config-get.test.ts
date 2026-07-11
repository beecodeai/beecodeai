/**
 * config get 命令测试
 *
 * 验证 config get 显示正确的端口（来自 resolveDaemonPort，不读 process.env.PORT）
 * 和当前 agent id（来自 BEECODEAI_AGENT_ID）。
 */

import { execSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:child_process', () => ({
  execSync: vi.fn(),
}))

describe('config get', () => {
  beforeEach(() => {
    vi.mocked(execSync).mockReset()
    delete process.env.BEECODEAI_PORT
    delete process.env.BEECODEAI_AGENT_ID
    delete process.env.PORT
    vi.resetModules()
  })

  afterEach(() => {
    delete process.env.BEECODEAI_PORT
    delete process.env.BEECODEAI_AGENT_ID
    delete process.env.PORT
    vi.restoreAllMocks()
  })

  it('端口来自 resolveDaemonPort（不读 process.env.PORT）', async () => {
    process.env.PORT = '5555' // 应该被忽略
    vi.mocked(execSync).mockReturnValue('argv[]=/usr/bin/node daemon run --port 9688')
    process.env.BEECODEAI_AGENT_ID = 'claude-dev'

    const { getConfigData } = await import('../../src/cli/commands/config.js')
    const data = getConfigData()
    expect(data.port).toBe(9688)
    expect(data.port).not.toBe(5555)
  })

  it('显示当前 agent id', async () => {
    process.env.BEECODEAI_AGENT_ID = 'claude-dev'
    const { getConfigData } = await import('../../src/cli/commands/config.js')
    const data = getConfigData()
    expect(data.agentId).toBe('claude-dev')
  })

  it('未设置 env 时从新结构 CWD 解析 agent id', async () => {
    delete process.env.BEECODEAI_AGENT_ID
    process.env.BEECODEAI_ENV = 'v4'
    const { getConfigData } = await import('../../src/cli/commands/config.js')
    const { getBeecodeaiDir } = await import('../../src/env-config.js')
    vi.spyOn(process, 'cwd').mockReturnValue(
      `${getBeecodeaiDir()}/tasks/task-123/workdirs/test-agent/daemon`,
    )
    const data = getConfigData()
    expect(data.agentId).toBe('test-agent')
  })

  it('包含必要的路径字段', async () => {
    process.env.BEECODEAI_AGENT_ID = 'claude-dev'
    const { getConfigData } = await import('../../src/cli/commands/config.js')
    const data = getConfigData()
    expect(data).toHaveProperty('dataDir')
    expect(data).toHaveProperty('host')
    expect(data).toHaveProperty('database')
    expect(data).toHaveProperty('uploads')
    expect(data).toHaveProperty('tasks')
  })
})
