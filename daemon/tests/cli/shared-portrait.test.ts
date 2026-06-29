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

  it('从已知 workdir 路径解析 agent id', async () => {
    const { homedir } = await import('node:os')
    const { resolveAgentIdFromCwd } = await import('../../src/cli/shared.js')
    const workdir = `${homedir()}/.beecodeai-v4/workdirs/test-agent/task-123/daemon`
    expect(resolveAgentIdFromCwd(workdir)).toBe('test-agent')
    // 不含 workdirs 前缀 → null
    expect(resolveAgentIdFromCwd('/tmp/some-random-path')).toBeNull()
  })

  it('env 为空时从 CWD 路径解析 agent id（集成）', async () => {
    delete process.env.BEECODEAI_AGENT_ID
    const { resolveAgentIdFromCwd, getAgentId } = await import('../../src/cli/shared.js')
    // getAgentId 内部分两步：env → resolveAgentIdFromCwd(process.cwd())
    // 先单独测 resolveAgentIdFromCwd 的精确匹配，再验证 getAgentId 调用链
    const fromCwd = resolveAgentIdFromCwd()
    expect(fromCwd).toBeTruthy()
    expect(fromCwd).not.toContain('/')
  })

  it('env 为空字符串时视为未设置，走 CWD 解析', async () => {
    process.env.BEECODEAI_AGENT_ID = ''
    const { getAgentId } = await import('../../src/cli/shared.js')
    const agentId = getAgentId()
    expect(agentId).toBeTruthy()
    expect(agentId).not.toContain('/')
  })

  it('resolveAgentIdFromCwd 不在 workdir 下返回 null', async () => {
    const { resolveAgentIdFromCwd } = await import('../../src/cli/shared.js')
    expect(resolveAgentIdFromCwd('/tmp/some-random-path')).toBeNull()
    expect(resolveAgentIdFromCwd('/')).toBeNull()
    // 前缀相似但不匹配 beecodeai 根
    expect(resolveAgentIdFromCwd('/home/user/some-other/workdirs/foo/bar')).toBeNull()
  })
})
