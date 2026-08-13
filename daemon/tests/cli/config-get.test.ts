/**
 * config get 命令测试
 *
 * 验证 config get 显示正确的端口（来自 resolveDaemonPort，不读 process.env.PORT）
 * 和当前 agent id（来自 session context）。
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
    delete process.env.PORT
    vi.resetModules()
  })

  afterEach(() => {
    delete process.env.BEECODEAI_PORT
    delete process.env.PORT
    vi.restoreAllMocks()
  })

  it('端口来自 resolveDaemonPort（不读 process.env.PORT）', async () => {
    process.env.PORT = '5555' // 应该被忽略
    vi.mocked(execSync).mockReturnValue('argv[]=/usr/bin/node daemon run --port 9688')

    const { getConfigData } = await import('../../src/cli/commands/config.js')
    const data = getConfigData()
    expect(data.port).toBe(9688)
    expect(data.port).not.toBe(5555)
  })

  it('显示当前 agent id', async () => {
    const sessionContext = await import('../../src/session-context.js')
    sessionContext.initializeSessionContext(
      sessionContext.encodeSessionContext({
        serverUrl: 'https://server.example.test',
        daemonUrl: 'http://127.0.0.1:9689',
        sessionId: 'session-config-get',
        agentId: 'claude-dev',
        taskId: 'task-a',
      }),
    )
    const { getConfigData } = await import('../../src/cli/commands/config.js')
    const data = getConfigData()
    expect(data.agentId).toBe('claude-dev')
  })

  it('未设置 session context 时不从 CWD 推断 agent id', async () => {
    process.env.BEECODEAI_ENV = 'v4'
    const { getConfigData } = await import('../../src/cli/commands/config.js')
    const { getBeecodeaiDir } = await import('../../src/env-config.js')
    vi.spyOn(process, 'cwd').mockReturnValue(
      `${getBeecodeaiDir()}/tasks/task-123/workdirs/test-agent/daemon`,
    )
    const data = getConfigData()
    expect(data.agentId).toBe('未设置')
  })

  it('包含必要的路径字段', async () => {
    const { getConfigData } = await import('../../src/cli/commands/config.js')
    const data = getConfigData()
    expect(data).toHaveProperty('dataDir')
    expect(data).toHaveProperty('host')
    expect(data).toHaveProperty('database')
    expect(data).toHaveProperty('uploads')
    expect(data).toHaveProperty('tasks')
  })
})
