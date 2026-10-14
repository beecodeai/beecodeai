import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  buildExternalProductInvocation,
  resolveExternalProduct,
  resolveNodeScriptEntry,
  resolveWindowsNpmShim,
} from '../../src/runtime/external-product'
import { LoginShellCommandError } from '../../src/services/login-shell'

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

  it('defaults the resolution cwd to the deployment data root', async () => {
    const previous = process.env.BEECODEAI_DIR
    process.env.BEECODEAI_DIR = '/deployment/data'
    try {
      const run = vi
        .fn()
        .mockResolvedValueOnce(Buffer.from('/usr/local/bin/tool\n'))
        .mockResolvedValueOnce(Buffer.from('1.2.3\n'))
      await expect(resolveExternalProduct('tool', { run })).resolves.toEqual({
        executable: '/usr/local/bin/tool',
        version: '1.2.3',
      })
      expect(run.mock.calls.map(([options]) => options.cwd)).toEqual([
        '/deployment/data',
        '/deployment/data',
      ])
    } finally {
      if (previous === undefined) delete process.env.BEECODEAI_DIR
      else process.env.BEECODEAI_DIR = previous
    }
  })

  it('returns unavailable only when executable discovery reports no match', async () => {
    await expect(
      resolveExternalProduct('goose', {
        run: vi.fn().mockRejectedValue(
          new LoginShellCommandError('nonzero_exit', 'goose executable discovery failed', {
            exitCode: 1,
            signal: null,
          }),
        ),
      }),
    ).resolves.toBeUndefined()
  })

  it('preserves login environment diagnostics instead of reporting the Runtime as absent', async () => {
    const error = new LoginShellCommandError(
      'nonzero_exit',
      'login environment failed with exit code 1: repository .mise.toml is not trusted',
      { exitCode: 1, signal: null },
    )
    await expect(
      resolveExternalProduct('pi', {
        run: vi.fn().mockRejectedValue(error),
      }),
    ).rejects.toBe(error)
  })

  it('preserves version startup failures for the Worker startup terminal', async () => {
    const error = new LoginShellCommandError('spawn', 'pi version failed to start')
    await expect(
      resolveExternalProduct('pi', {
        run: vi
          .fn()
          .mockResolvedValueOnce(Buffer.from('/home/user/.local/bin/pi\n'))
          .mockRejectedValueOnce(error),
      }),
    ).rejects.toBe(error)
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

describe('resolveWindowsNpmShim', () => {
  it('parses the npm shim JS entry and launches it through node', () => {
    const dir = mkdtempSync(join(tmpdir(), 'npm-shim-'))
    try {
      const shim = join(dir, 'pi.cmd')
      writeFileSync(
        shim,
        '@ECHO off\r\n"%dp0%\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js" %*\r\n',
      )
      const resolved = resolveWindowsNpmShim(shim, 'win32')
      expect(resolved?.entry.replace(/\\/g, '/')).toMatch(
        /node_modules\/@earendil-works\/pi-coding-agent\/dist\/bundle\/cli\.js$/,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fails loud when a Windows shim has no JS entry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'npm-shim-'))
    try {
      const shim = join(dir, 'broken.cmd')
      writeFileSync(shim, '@ECHO off\r\nrem no node entry\r\n')
      expect(() => resolveWindowsNpmShim(shim, 'win32')).toThrow(/解析出 JS entry/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('ignores non-Windows platforms and non-shim executables', () => {
    expect(resolveWindowsNpmShim('C:\\x\\pi.cmd', 'linux')).toBeUndefined()
    expect(resolveWindowsNpmShim('C:\\x\\pi.exe', 'win32')).toBeUndefined()
  })
})

describe('resolveNodeScriptEntry', () => {
  it('resolves a POSIX bin symlink to its real JS entry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'node-entry-'))
    try {
      const entry = join(dir, 'lib', 'node_modules', 'pkg', 'cli.js')
      mkdirSync(dirname(entry), { recursive: true })
      writeFileSync(entry, '#!/usr/bin/env node\n')
      const bin = join(dir, 'bin', 'tool')
      mkdirSync(dirname(bin), { recursive: true })
      symlinkSync(entry, bin)
      expect(resolveNodeScriptEntry(bin, 'linux')).toBe(entry)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('accepts an extensionless Node script via its shebang', () => {
    const dir = mkdtempSync(join(tmpdir(), 'node-entry-'))
    try {
      const entry = join(dir, 'bin', 'codebuddy')
      mkdirSync(dirname(entry), { recursive: true })
      writeFileSync(entry, '#!/usr/bin/env node\n')
      expect(resolveNodeScriptEntry(entry, 'linux')).toBe(entry)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects shell scripts and native executables', () => {
    const dir = mkdtempSync(join(tmpdir(), 'node-entry-'))
    try {
      const shell = join(dir, 'qwen')
      const native = join(dir, 'mimo')
      writeFileSync(shell, '#!/usr/bin/env sh\nexec ./qwen\n')
      writeFileSync(native, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]))
      expect(resolveNodeScriptEntry(shell, 'linux')).toBeUndefined()
      expect(resolveNodeScriptEntry(native, 'linux')).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
