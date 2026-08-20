import { execSync } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enrichWindowsDaemonStatus } from '../../src/cli/commands/daemon'
import { runWithJsonResponse } from './run-cli-test-helpers'

vi.mock('node:child_process', () => ({ execSync: vi.fn() }))

describe('daemon status', () => {
  afterEach(() => vi.restoreAllMocks())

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

  it('uses the active service port rather than invocation environment port', async () => {
    vi.mocked(execSync).mockImplementation((command: string) => {
      if (command.startsWith('systemctl is-active')) return 'active\n' as never
      if (command.startsWith('systemctl show')) return 'argv[]=daemon run --port 9690' as never
      throw new Error(`unexpected ${command}`)
    })
    const { result, requests } = await runWithJsonResponse(
      ['daemon', 'status'],
      { buildId: 'build-1', sdkVersion: 'test', activeQueries: 0 },
      { env: { BEECODEAI_SESSION_CONTEXT: undefined, BEECODEAI_PORT: '9688' } },
    )

    expect(requests[0].request.url).toBe('http://localhost:9690/api/daemon/status')
    expect(result.stdout).toContain('构建: build-1')
    expect(result.stdout).not.toContain('版本: 0.1.0')
  })

  it('does not query when the active service command has no port', async () => {
    vi.mocked(execSync).mockImplementation((command: string) => {
      if (command.startsWith('systemctl is-active')) return 'active\n' as never
      if (command.startsWith('systemctl show')) return 'argv[]=daemon run' as never
      throw new Error(`unexpected ${command}`)
    })
    const { result, requests } = await runWithJsonResponse(['daemon', 'status'], {})

    expect(result.exitCode).toBe(0)
    expect(requests).toEqual([])
    expect(result.stdout).toContain('无法从 systemd service 解析监听端口')
  })
})
