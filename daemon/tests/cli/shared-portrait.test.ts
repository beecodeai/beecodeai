/**
 * CLI daemon routing and session identity tests.
 */

import { execSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:child_process', () => ({
  execSync: vi.fn(),
}))

async function installContext(
  overrides: Partial<{
    serverUrl: string
    daemonUrl: string
    sessionId: string
    agentId: string
    taskId: number
  }> = {},
) {
  const sessionContext = await import('../../src/session-context.js')
  sessionContext.initializeSessionContext({
    BEECODEAI_SESSION_CONTEXT: sessionContext.encodeSessionContext({
      serverUrl: 'https://server.example.test/control/',
      daemonUrl: 'http://127.0.0.1:9876/control/',
      sessionId: 682442,
      agentId: 331866,
      taskId: 1021,
      ...overrides,
    }),
  })
}

describe('daemon routing', () => {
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

  it('session context provides the complete session-local API base URL', async () => {
    await installContext()
    const { resolveDaemonBaseUrl } = await import('../../src/cli/shared.js')
    expect(resolveDaemonBaseUrl()).toBe('http://127.0.0.1:9876/control')
    expect(execSync).not.toHaveBeenCalled()
  })

  it('carries the canonical Session context on Server requests', async () => {
    await installContext({ sessionId: 627611, agentId: 529838, taskId: 1019 })
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }))
    const { serverApiCall } = await import('../../src/cli/shared.js')

    await expect(serverApiCall('comment/create', { taskId: 1019 })).resolves.toEqual({
      ok: true,
    })
    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers)
    const encoded = headers.get('x-beecodeai-session-context')
    expect(encoded).not.toBeNull()
    expect(JSON.parse(Buffer.from(encoded as string, 'base64url').toString('utf8'))).toEqual({
      serverUrl: 'https://server.example.test/control',
      daemonUrl: 'http://127.0.0.1:9876/control',
      sessionId: 627611,
      agentId: 529838,
      taskId: 1019,
    })
  })

  it('maps endpoint connection failures to the canonical transport error', async () => {
    await installContext()
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'))
    const { serverApiCall } = await import('../../src/cli/shared.js')

    await expect(serverApiCall('agent/list')).rejects.toMatchObject({
      code: 'EndpointUnreachable',
      status: 503,
    })
  })

  it('fails a stalled Daemon request at the canonical deadline', async () => {
    await installContext()
    const controller = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      const signal = init?.signal
      if (!signal) return Promise.reject(new Error('Daemon request has no deadline signal'))
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })
    const { daemonApiCall } = await import('../../src/cli/shared.js')

    const pending = daemonApiCall('daemon/resource')
    controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))

    await expect(pending).rejects.toMatchObject({
      code: 'OutcomeUnknown',
      status: 504,
    })
    expect(timeout).toHaveBeenCalledWith(5000)
  })

  it('resolves Server and Daemon URLs independently', async () => {
    await installContext()
    const { resolveDaemonBaseUrl, resolveServerBaseUrl } = await import('../../src/cli/shared.js')
    expect(resolveServerBaseUrl()).toBe('https://server.example.test/control')
    expect(resolveDaemonBaseUrl()).toBe('http://127.0.0.1:9876/control')
  })

  it('does not read BEECODEAI_DAEMON_URL without session context', async () => {
    process.env.BEECODEAI_DAEMON_URL = 'http://127.0.0.1:7777/control'
    process.env.BEECODEAI_PORT = '9999'
    const { resolveDaemonBaseUrl } = await import('../../src/cli/shared.js')
    expect(() => resolveDaemonBaseUrl()).toThrow(/daemonUrl/)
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

  it('非 Linux 平台不启动 systemctl 查询', async () => {
    const { resolveServicePort } = await import('../../src/cli/shared.js')
    expect(resolveServicePort('win32')).toBeNull()
    expect(execSync).not.toHaveBeenCalled()
  })

  it('systemctl 查询失败（非 Linux/无 systemd）fallback 到默认 9628', async () => {
    vi.mocked(execSync).mockImplementation(() => {
      throw new Error('systemctl not found')
    })
    const { resolveDaemonPort } = await import('../../src/cli/shared.js')
    expect(resolveDaemonPort()).toBe(9628)
  })
})

describe('session identity', () => {
  beforeEach(() => {
    delete process.env.BEECODEAI_AGENT_ID
    delete process.env.BEECODEAI_TASK_ID
    vi.resetModules()
  })

  afterEach(() => {
    delete process.env.BEECODEAI_AGENT_ID
    delete process.env.BEECODEAI_TASK_ID
  })

  it('reads agent and task identity from session context', async () => {
    await installContext({ agentId: 529838, taskId: 1019 })
    const { getAgentId, getAuthorTaskId } = await import('../../src/cli/shared.js')
    expect(getAgentId()).toBe(529838)
    expect(getAuthorTaskId()).toBe(1019)
  })

  it('does not read identity environment variables without session context', async () => {
    process.env.BEECODEAI_AGENT_ID = 'env-agent'
    process.env.BEECODEAI_TASK_ID = 'env-task'
    const { getAgentId, getAuthorTaskId } = await import('../../src/cli/shared.js')
    expect(getAgentId()).toBeNull()
    expect(getAuthorTaskId()).toBeNull()
  })

  it('requireAgentId fails without session context', async () => {
    const { requireAgentId } = await import('../../src/cli/shared.js')
    expect(() => requireAgentId()).toThrow(/session context/)
  })

  it('requireTaskId fails without session context', async () => {
    const { requireTaskId } = await import('../../src/cli/shared.js')
    expect(() => requireTaskId()).toThrow(/session context/)
  })
})
