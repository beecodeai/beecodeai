import { describe, expect, it, vi } from 'vitest'
import {
  buildExternalProductInvocation,
  resolveExternalProduct,
} from '../../src/runtime/external-product'

describe('external Runtime product discovery', () => {
  it('runs a Windows command shim through ComSpec', () => {
    expect(
      buildExternalProductInvocation(
        'C:\\Users\\tester\\AppData\\Roaming\\npm\\codex.cmd',
        ['app-server'],
        { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      ),
    ).toEqual({
      executable: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/s', '/c', 'C:\\Users\\tester\\AppData\\Roaming\\npm\\codex.cmd', 'app-server'],
    })
  })

  it('resolves an absolute executable and version through the user login shell', async () => {
    const run = vi
      .fn()
      .mockResolvedValueOnce(Buffer.from('/home/user/.local/bin/codex\n'))
      .mockResolvedValueOnce(Buffer.from('codex-cli 1.2.3\n'))

    const resolvedEnv = { PATH: '/managed/bin' }
    await expect(
      resolveExternalProduct('codex', {
        cwd: '/workspace/project',
        resolvedEnv,
        run,
      }),
    ).resolves.toEqual({
      executable: '/home/user/.local/bin/codex',
      version: 'codex-cli 1.2.3',
    })
    expect(run.mock.calls.map(([options]) => [options.executable, options.args])).toEqual([
      ['which', ['codex']],
      ['/home/user/.local/bin/codex', ['--version']],
    ])
    expect(run.mock.calls.map(([options]) => [options.cwd, options.resolvedEnv])).toEqual([
      ['/workspace/project', resolvedEnv],
      ['/workspace/project', resolvedEnv],
    ])
  })

  it('returns unavailable when discovery or version startup fails', async () => {
    await expect(
      resolveExternalProduct('goose', {
        run: vi.fn().mockRejectedValue(new Error('not found')),
      }),
    ).resolves.toBeUndefined()
  })

  it('resolves an executable Windows shim through where.exe', async () => {
    const run = vi
      .fn()
      .mockResolvedValueOnce(
        Buffer.from(
          'C:\\Users\\tester\\AppData\\Roaming\\npm\\claude\r\nC:\\Users\\tester\\AppData\\Roaming\\npm\\claude.cmd\r\n',
        ),
      )
      .mockResolvedValueOnce(Buffer.from('1.47.0\r\n'))

    await expect(
      resolveExternalProduct('claude', {
        platform: 'win32',
        resolvedEnv: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
        run,
      }),
    ).resolves.toEqual({
      executable: 'C:\\Users\\tester\\AppData\\Roaming\\npm\\claude.cmd',
      version: '1.47.0',
    })
    expect(run.mock.calls.map(([options]) => [options.executable, options.args])).toEqual([
      ['where.exe', ['claude']],
      [
        'C:\\Windows\\System32\\cmd.exe',
        ['/d', '/s', '/c', 'C:\\Users\\tester\\AppData\\Roaming\\npm\\claude.cmd', '--version'],
      ],
    ])
  })
})
