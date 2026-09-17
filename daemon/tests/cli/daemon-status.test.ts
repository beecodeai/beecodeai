import { execSync } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enrichWindowsDaemonStatus } from '../../src/cli/commands/daemon'
import { runWithJsonResponse } from './run-cli-test-helpers'

vi.mock('node:child_process', () => ({ execSync: vi.fn() }))

const runtimeState = vi.hoisted(() => ({
  current: null as {
    port: number
    instanceId: string
    pid: number
    buildId: string
    startedAt: number
  } | null,
}))
vi.mock('../../src/cli/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/shared')>()
  return { ...actual, readDeploymentRuntimeState: () => runtimeState.current }
})

function mockSystemdActive(active: boolean): void {
  vi.mocked(execSync).mockImplementation((command: string) => {
    if (command.startsWith('systemctl is-active')) {
      return `${active ? 'active' : 'inactive'}\n` as never
    }
    throw new Error(`unexpected ${command}`)
  })
}

describe('daemon status', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    runtimeState.current = null
  })

  it('preserves the saved Windows configuration in the status contract', () => {
    expect(
      enrichWindowsDaemonStatus(
        { service: 'BeeCodeAI Daemon v6', health: true },
        { valid: true, config: { computerId: 56006, serverUrl: 'http://127.0.0.1:10003' } },
        { registered: false },
      ),
    ).toEqual({
      service: 'BeeCodeAI Daemon v6',
      health: true,
      configured: true,
      serverUrl: 'http://127.0.0.1:10003',
      computerId: 56006,
      registered: false,
    })
  })

  it('queries the explicit --port', async () => {
    mockSystemdActive(true)
    const { result, requests } = await runWithJsonResponse(
      ['daemon', 'status', '--port', '9688'],
      { buildId: 'build-1', sdkVersion: 'test', activeQueries: 0 },
      { env: { BEECODEAI_SESSION_CONTEXT: undefined } },
    )

    expect(requests[0].request.url).toBe('http://127.0.0.1:9688/api/daemon/status')
    expect(result.stdout).toContain('构建: build-1')
  })

  it('uses the published runtime state port when no --port is given', async () => {
    mockSystemdActive(true)
    runtimeState.current = { port: 43210, instanceId: 'inst-1', pid: 1, buildId: 'b', startedAt: 0 }
    const { result, requests } = await runWithJsonResponse(
      ['daemon', 'status'],
      { instanceId: 'inst-1', buildId: 'build-1', sdkVersion: 'test', activeQueries: 0 },
      { env: { BEECODEAI_SESSION_CONTEXT: undefined } },
    )

    expect(requests[0].request.url).toBe('http://127.0.0.1:43210/api/daemon/status')
    expect(result.stdout).toContain('端口: 43210')
    expect(result.stdout).toContain('构建: build-1')
  })

  it('explicit --port wins over a stale runtime state file', async () => {
    mockSystemdActive(true)
    runtimeState.current = {
      port: 43210,
      instanceId: 'inst-current',
      pid: 1,
      buildId: 'b',
      startedAt: 0,
    }
    const { result, requests } = await runWithJsonResponse(
      ['daemon', 'status', '--port', '45555'],
      { instanceId: 'inst-old', buildId: 'build-explicit', sdkVersion: 'test', activeQueries: 0 },
      { env: { BEECODEAI_SESSION_CONTEXT: undefined } },
    )

    expect(requests[0].request.url).toBe('http://127.0.0.1:45555/api/daemon/status')
    expect(result.stdout).toContain('构建: build-explicit')
    expect(result.stdout).not.toContain('运行端口已过期')
  })

  it('reports a stale published port instead of a wrong daemon', async () => {
    mockSystemdActive(true)
    runtimeState.current = {
      port: 43210,
      instanceId: 'inst-current',
      pid: 1,
      buildId: 'b',
      startedAt: 0,
    }
    const { result } = await runWithJsonResponse(
      ['daemon', 'status'],
      { instanceId: 'inst-old', buildId: 'build-old' },
      { env: { BEECODEAI_SESSION_CONTEXT: undefined } },
    )

    expect(result.stdout).toContain('运行端口已过期')
    expect(result.stdout).not.toContain('构建: build-old')
  })

  it('does not probe when no runtime state is published', async () => {
    mockSystemdActive(true)
    const { result, requests } = await runWithJsonResponse(
      ['daemon', 'status'],
      {},
      { env: { BEECODEAI_SESSION_CONTEXT: undefined } },
    )

    expect(requests).toEqual([])
    expect(result.stdout).toContain('运行端口未发布')
  })

  it('does not query when daemon is not active', async () => {
    mockSystemdActive(false)
    const { result, requests } = await runWithJsonResponse(['daemon', 'status'], {})

    expect(result.exitCode).toBe(0)
    expect(requests).toEqual([])
  })
})
