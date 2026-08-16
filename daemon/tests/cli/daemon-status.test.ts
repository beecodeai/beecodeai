import { execSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:child_process', () => ({
  execSync: vi.fn(),
}))

import { Command } from 'commander'
import { registerDaemonCommands } from '../../src/cli/commands/daemon.js'
import { setGlobalOpts } from '../../src/cli/shared.js'

describe('daemon status', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    setGlobalOpts({ json: false })
    process.env.BEECODEAI_PORT = '9688'
    vi.mocked(execSync).mockImplementation((command: string) => {
      if (command.startsWith('systemctl is-active')) return 'active\n' as never
      if (command.startsWith('systemctl show -p ExecStart')) {
        return 'argv[]=/usr/bin/node daemon run --port 9690' as never
      }
      throw new Error(`unexpected command: ${command}`)
    })
    fetchMock.mockReset().mockResolvedValue({
      ok: true,
      json: async () => ({
        buildId: '20260816051456-6a335a4155d9',
        sdkVersion: 'test',
        activeQueries: 0,
      }),
    })
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    delete process.env.BEECODEAI_PORT
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('uses the active service port instead of an inherited client port', async () => {
    const program = new Command()
    registerDaemonCommands(program)

    await program.parseAsync(['node', 'test', 'daemon', 'status'])

    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:9690/api/daemon/status',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
    expect(console.log).toHaveBeenCalledWith('端口: 9690')
    expect(console.log).toHaveBeenCalledWith('构建: 20260816051456-6a335a4155d9')
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('版本: 0.1.0'))
  })

  it('keeps the canonical buildId in JSON output without a legacy version field', async () => {
    setGlobalOpts({ json: true })
    const program = new Command()
    registerDaemonCommands(program)

    await program.parseAsync(['node', 'test', 'daemon', 'status'])

    const logged = vi.mocked(console.log).mock.calls.at(-1)?.[0]
    expect(JSON.parse(String(logged))).toEqual({
      service: 'beecodeai-daemon-v6',
      active: true,
      port: 9690,
      buildId: '20260816051456-6a335a4155d9',
      sdkVersion: 'test',
      activeQueries: 0,
    })
  })

  it('reports an unparsable active service instead of querying the inherited client port', async () => {
    vi.mocked(execSync).mockImplementation((command: string) => {
      if (command.startsWith('systemctl is-active')) return 'active\n' as never
      if (command.startsWith('systemctl show -p ExecStart'))
        return 'argv[]=/usr/bin/node daemon run' as never
      throw new Error(`unexpected command: ${command}`)
    })
    const program = new Command()
    registerDaemonCommands(program)

    await program.parseAsync(['node', 'test', 'daemon', 'status'])

    expect(fetchMock).not.toHaveBeenCalled()
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining('无法从 systemd service 解析监听端口'),
    )
  })
})
