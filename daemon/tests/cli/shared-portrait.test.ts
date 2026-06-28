/**
 * shared.ts 端口解析 + agent id 解析测试
 *
 * 覆盖 resolveDaemonPort 的三级 fallback 和 getAgentId 的环境变量读取。
 */

import { execSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:child_process', () => ({
  execSync: vi.fn(),
}))

describe('resolveDaemonPort', () => {
  beforeEach(() => {
    vi.mocked(execSync).mockReset()
    delete process.env.BEECODEAI_PORT
    vi.resetModules()
  })

  afterEach(() => {
    delete process.env.BEECODEAI_PORT
  })

  it('优先使用 BEECODEAI_PORT 环境变量', async () => {
    process.env.BEECODEAI_PORT = '9999'
    const { resolveDaemonPort } = await import('../../src/cli/shared.js')
    expect(resolveDaemonPort()).toBe(9999)
  })

  it('BEECODEAI_PORT 优先级高于 systemd ExecStart 解析', async () => {
    process.env.BEECODEAI_PORT = '9999'
    vi.mocked(execSync).mockReturnValue('argv[]=/usr/bin/node daemon run --port 9688')
    const { resolveDaemonPort } = await import('../../src/cli/shared.js')
    expect(resolveDaemonPort()).toBe(9999)
    expect(execSync).not.toHaveBeenCalled()
  })

  it('BEECODEAI_PORT 未设置时 fallback 到 systemd ExecStart 解析', async () => {
    vi.mocked(execSync).mockReturnValue('argv[]=/usr/bin/node daemon run --port 9688')
    const { resolveDaemonPort } = await import('../../src/cli/shared.js')
    expect(resolveDaemonPort()).toBe(9688)
  })

  it('systemd ExecStart 无 --port 参数时 fallback 到默认 9628', async () => {
    vi.mocked(execSync).mockReturnValue('argv[]=/usr/bin/node daemon run')
    const { resolveDaemonPort } = await import('../../src/cli/shared.js')
    expect(resolveDaemonPort()).toBe(9628)
  })

  it('systemctl 查询失败（非 Linux/无 systemd）fallback 到默认 9628', async () => {
    vi.mocked(execSync).mockImplementation(() => {
      throw new Error('systemctl not found')
    })
    const { resolveDaemonPort } = await import('../../src/cli/shared.js')
    expect(resolveDaemonPort()).toBe(9628)
  })

  it('所有 fallback 都失败时返回默认 9628', async () => {
    vi.mocked(execSync).mockImplementation(() => {
      throw new Error('systemctl not found')
    })
    const { resolveDaemonPort } = await import('../../src/cli/shared.js')
    expect(resolveDaemonPort()).toBe(9628)
  })
})

describe('getAgentId', () => {
  beforeEach(() => {
    delete process.env.BEECODEAI_AGENT_ID
    vi.resetModules()
  })

  afterEach(() => {
    delete process.env.BEECODEAI_AGENT_ID
  })

  it('返回 BEECODEAI_AGENT_ID 环境变量值', async () => {
    process.env.BEECODEAI_AGENT_ID = 'claude-dev'
    const { getAgentId } = await import('../../src/cli/shared.js')
    expect(getAgentId()).toBe('claude-dev')
  })

  it('未设置 BEECODEAI_AGENT_ID 时抛错', async () => {
    delete process.env.BEECODEAI_AGENT_ID
    const { getAgentId } = await import('../../src/cli/shared.js')
    expect(() => getAgentId()).toThrow(/BEECODEAI_AGENT_ID/)
  })

  it('空字符串视为未设置', async () => {
    process.env.BEECODEAI_AGENT_ID = ''
    const { getAgentId } = await import('../../src/cli/shared.js')
    expect(() => getAgentId()).toThrow(/BEECODEAI_AGENT_ID/)
  })
})
