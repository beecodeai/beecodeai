import { execSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:child_process', () => ({
  execSync: vi.fn(),
}))

import { Command } from 'commander'
import { registerDaemonCommands } from '../../src/cli/commands/daemon.js'

describe('daemon status', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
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
      json: async () => ({ version: '0.1.0', sdkVersion: 'test', activeQueries: 0 }),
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
