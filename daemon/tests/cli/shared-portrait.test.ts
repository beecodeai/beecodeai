/**
 * shared.ts 端口解析 + agent id / task id 解析测试
 *
 * 覆盖 resolveDaemonPort 的三级 fallback、getAgentId/requireAgentId、requireTaskId。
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
    delete process.env.BEECODEAI_DAEMON_URL
    vi.resetModules()
  })

  afterEach(() => {
    delete process.env.BEECODEAI_PORT
    delete process.env.BEECODEAI_DAEMON_URL
  })

  it('BEECODEAI_DAEMON_URL provides the complete session-local API base URL', async () => {
    process.env.BEECODEAI_DAEMON_URL = 'http://127.0.0.1:9876/control/'
    const { resolveDaemonBaseUrl } = await import('../../src/cli/shared.js')
    expect(resolveDaemonBaseUrl()).toBe('http://127.0.0.1:9876/control')
    expect(execSync).not.toHaveBeenCalled()
  })

  it('BEECODEAI_DAEMON_URL 非法时 fail-fast，不回退到端口发现', async () => {
    process.env.BEECODEAI_DAEMON_URL = 'not-a-url'
    const { resolveDaemonBaseUrl } = await import('../../src/cli/shared.js')
    expect(() => resolveDaemonBaseUrl()).toThrow(/有效的 HTTP\(S\) URL/)
    expect(execSync).not.toHaveBeenCalled()
  })

  it('BEECODEAI_DAEMON_URL 拒绝非 HTTP 协议和 query/hash', async () => {
    const { resolveDaemonBaseUrl } = await import('../../src/cli/shared.js')
    process.env.BEECODEAI_DAEMON_URL = 'file:///tmp/socket'
    expect(() => resolveDaemonBaseUrl()).toThrow(/无 query\/hash 的 HTTP\(S\) URL/)
    process.env.BEECODEAI_DAEMON_URL = 'http://127.0.0.1:9876?target=prod'
    expect(() => resolveDaemonBaseUrl()).toThrow(/无 query\/hash 的 HTTP\(S\) URL/)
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
    vi.restoreAllMocks()
  })

  it('返回 BEECODEAI_AGENT_ID 环境变量值', async () => {
    process.env.BEECODEAI_AGENT_ID = 'claude-dev'
    const { getAgentId } = await import('../../src/cli/shared.js')
    expect(getAgentId()).toBe('claude-dev')
  })

  it('env 为空时不从 CWD 推断 agent id', async () => {
    delete process.env.BEECODEAI_AGENT_ID
    process.env.BEECODEAI_ENV = 'v4'
    const { getAgentId } = await import('../../src/cli/shared.js')
    const { getBeecodeaiDir } = await import('../../src/env-config.js')
    vi.spyOn(process, 'cwd').mockReturnValue(
      `${getBeecodeaiDir()}/tasks/task-123/workdirs/test-agent/daemon`,
    )
    expect(getAgentId()).toBeNull()
  })

  it('env 为空字符串时视为未设置且不从 CWD 推断', async () => {
    process.env.BEECODEAI_AGENT_ID = ''
    process.env.BEECODEAI_ENV = 'v4'
    const { getAgentId } = await import('../../src/cli/shared.js')
    const { getBeecodeaiDir } = await import('../../src/env-config.js')
    vi.spyOn(process, 'cwd').mockReturnValue(
      `${getBeecodeaiDir()}/tasks/task-123/workdirs/test-agent/daemon`,
    )
    expect(getAgentId()).toBeNull()
  })

  it('resolveAgentIdFromCwd 不在 workdir 下返回 null', async () => {
    const { resolveAgentIdFromCwd } = await import('../../src/cli/shared.js')
    expect(resolveAgentIdFromCwd('/tmp/some-random-path')).toBeNull()
    expect(resolveAgentIdFromCwd('/')).toBeNull()
    // 前缀相似但不匹配 beecodeai 根
    expect(resolveAgentIdFromCwd('/home/user/some-other/tasks/t/workdirs/foo/bar')).toBeNull()
  })

  it('从新结构 workdir 路径解析 agent id（tasks/{taskId}/workdirs/{agentId}）', async () => {
    process.env.BEECODEAI_ENV = 'v4'
    const { resolveAgentIdFromCwd } = await import('../../src/cli/shared.js')
    const { getBeecodeaiDir } = await import('../../src/env-config.js')
    const workdir = `${getBeecodeaiDir()}/tasks/task-123/workdirs/test-agent/daemon`
    expect(resolveAgentIdFromCwd(workdir)).toBe('test-agent')
    expect(resolveAgentIdFromCwd('/tmp/some-random-path')).toBeNull()
    // credentials 子路径不被误判为 agent workdir
    expect(resolveAgentIdFromCwd(`${getBeecodeaiDir()}/tasks/task-123/credentials`)).toBeNull()
  })
})

describe('requireAgentId', () => {
  beforeEach(() => {
    delete process.env.BEECODEAI_AGENT_ID
    vi.resetModules()
  })

  afterEach(() => {
    delete process.env.BEECODEAI_AGENT_ID
    vi.restoreAllMocks()
  })

  it('env 有效时返回 agent id', async () => {
    process.env.BEECODEAI_AGENT_ID = 'claude-dev'
    const { requireAgentId } = await import('../../src/cli/shared.js')
    expect(requireAgentId()).toBe('claude-dev')
  })

  it('env 为空时即使 CWD 在 workdir 下也拒绝推断身份', async () => {
    delete process.env.BEECODEAI_AGENT_ID
    process.env.BEECODEAI_ENV = 'v4'
    const { requireAgentId } = await import('../../src/cli/shared.js')
    const { getBeecodeaiDir } = await import('../../src/env-config.js')
    vi.spyOn(process, 'cwd').mockReturnValue(
      `${getBeecodeaiDir()}/tasks/task-123/workdirs/test-agent/daemon`,
    )
    expect(() => requireAgentId()).toThrow(/无法确定 Agent 身份/)
  })

  it('env 无且 CWD 不在 workdir 下时抛异常', async () => {
    delete process.env.BEECODEAI_AGENT_ID
    vi.spyOn(process, 'cwd').mockReturnValue('/tmp/non-workdir')
    const { requireAgentId } = await import('../../src/cli/shared.js')
    expect(() => requireAgentId()).toThrow(/无法确定 Agent 身份/)
  })
})

describe('requireTaskId', () => {
  beforeEach(() => {
    delete process.env.BEECODEAI_TASK_ID
    vi.resetModules()
  })

  afterEach(() => {
    delete process.env.BEECODEAI_TASK_ID
    vi.restoreAllMocks()
  })

  it('env 有效时返回 task id', async () => {
    process.env.BEECODEAI_TASK_ID = 'task-456'
    const { requireTaskId } = await import('../../src/cli/shared.js')
    expect(requireTaskId()).toBe('task-456')
  })

  it('env 为空时即使 CWD 在 workdir 下也拒绝推断任务', async () => {
    delete process.env.BEECODEAI_TASK_ID
    process.env.BEECODEAI_ENV = 'v4'
    const { requireTaskId } = await import('../../src/cli/shared.js')
    const { getBeecodeaiDir } = await import('../../src/env-config.js')
    vi.spyOn(process, 'cwd').mockReturnValue(
      `${getBeecodeaiDir()}/tasks/task-123/workdirs/test-agent/daemon`,
    )
    expect(() => requireTaskId()).toThrow(/无法确定 Task 上下文/)
  })

  it('env 无且 CWD 不在 workdir 下时抛异常', async () => {
    delete process.env.BEECODEAI_TASK_ID
    vi.spyOn(process, 'cwd').mockReturnValue('/tmp/non-workdir')
    const { requireTaskId } = await import('../../src/cli/shared.js')
    expect(() => requireTaskId()).toThrow(/无法确定 Task 上下文/)
  })
})
