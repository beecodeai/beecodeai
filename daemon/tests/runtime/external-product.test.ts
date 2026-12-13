import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  buildExternalProductInvocation,
  buildExternalProductSpawnInvocation,
  resolveExternalProduct,
  resolveExternalProductPath,
  resolveNodeScriptEntry,
  resolveSessionStartupProduct,
  resolveWindowsNpmShim,
} from '../../src/runtime/external-product'
import { LoginShellCommandError } from '../../src/services/login-shell'

describe('external Runtime product discovery', () => {
  it('changes only the version budget for session startup, including Node', async () => {
    for (const command of ['pi', 'node']) {
      for (const [resolve, timeoutMs] of [
        [resolveExternalProduct, 10_000],
        [resolveSessionStartupProduct, 20_000],
      ] as const) {
        const run = vi
          .fn()
          .mockResolvedValueOnce(Buffer.from(`/managed/bin/${command}\n`))
          .mockResolvedValueOnce(Buffer.from('1.2.3\n'))
        await expect(
          resolve(command, { cwd: '/managed', platform: 'linux', run }),
        ).resolves.toEqual({ executable: `/managed/bin/${command}`, version: '1.2.3' })
        expect(run.mock.calls.map(([call]) => call.timeoutMs)).toEqual([5_000, timeoutMs])
      }
    }
  })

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

  it('android：按 $PREFIX/bin → ~/.local/bin 的顺序发现（不走 which）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'external-product-android-'))
    const previousPrefix = process.env.PREFIX
    const previousHome = process.env.HOME
    try {
      const coreBin = join(root, 'runtime/usr/bin')
      const userBin = join(root, 'home/.local/bin')
      mkdirSync(coreBin, { recursive: true })
      mkdirSync(userBin, { recursive: true })
      process.env.PREFIX = join(root, 'runtime/usr')
      process.env.HOME = join(root, 'home')

      const run = vi.fn().mockResolvedValue(Buffer.from('codex-cli 0.172.0\n'))
      // 只装在 ~/.local/bin：$PREFIX/bin 没有同名文件时命中用户目录。
      writeFileSync(join(userBin, 'codex'), '#!/bin/sh\n', { mode: 0o755 })
      await expect(
        resolveExternalProduct('codex', { cwd: root, platform: 'android', run }),
      ).resolves.toEqual({ executable: join(userBin, 'codex'), version: 'codex-cli 0.172.0' })
      expect(run).toHaveBeenCalledTimes(1)
      // 版本探测必须经过登录 shell 的 exec 入口：daemon 跑在 ART 进程里，兼容层只对
      // 「被 exec 启动的进程」生效（直接 spawn 会 ENOENT）。
      expect(run.mock.calls[0]![0]).toMatchObject({
        executable: join(root, 'runtime/usr/bin/bash'),
        args: [
          '-c',
          'exec "$@"',
          'beecodeai-external-product',
          join(userBin, 'codex'),
          '--version',
        ],
      })

      // 两处都有时预装（核心）优先：Pi 的「升级成功但版本没变」正是这个顺序的表现。
      writeFileSync(join(coreBin, 'codex'), '#!/bin/sh\n', { mode: 0o755 })
      await expect(
        resolveExternalProduct('codex', { cwd: root, platform: 'android', run }),
      ).resolves.toEqual({ executable: join(coreBin, 'codex'), version: 'codex-cli 0.172.0' })
    } finally {
      if (previousPrefix === undefined) delete process.env.PREFIX
      else process.env.PREFIX = previousPrefix
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
      rmSync(root, { recursive: true, force: true })
    }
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

  it('android：登录 shell 报 126/127 时按「起不来」处理，而不是普通退出码', async () => {
    const root = mkdtempSync(join(tmpdir(), 'external-product-android-fail-'))
    const previousPrefix = process.env.PREFIX
    const previousHome = process.env.HOME
    try {
      process.env.PREFIX = join(root, 'runtime/usr')
      process.env.HOME = join(root, 'home')
      const userBin = join(root, 'home/.local/bin')
      mkdirSync(userBin, { recursive: true })
      writeFileSync(join(userBin, 'claude'), 'broken', { mode: 0o755 })

      for (const exitCode of [126, 127]) {
        const run = vi.fn().mockRejectedValue(
          new LoginShellCommandError('nonzero_exit', 'exec failed with exit code ' + exitCode, {
            exitCode,
            signal: null,
          }),
        )
        await expect(
          resolveExternalProduct('claude', { cwd: root, platform: 'android', run }),
        ).rejects.toMatchObject({ kind: 'spawn', exitCode })
      }
    } finally {
      if (previousPrefix === undefined) delete process.env.PREFIX
      else process.env.PREFIX = previousPrefix
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('android：只发现路径时不启动产品（登录探测自己决定参数与环境）', async () => {
    const previousPrefix = process.env.PREFIX
    const previousHome = process.env.HOME
    const root = mkdtempSync(join(tmpdir(), 'external-product-path-'))
    try {
      process.env.PREFIX = join(root, 'runtime/usr')
      process.env.HOME = join(root, 'home')
      const coreBin = join(root, 'runtime/usr/bin')
      mkdirSync(coreBin, { recursive: true })
      writeFileSync(join(coreBin, 'codex'), '#!/bin/sh\n', { mode: 0o755 })

      const run = vi.fn()
      await expect(
        resolveExternalProductPath('codex', { cwd: root, platform: 'android', run }),
      ).resolves.toBe(join(coreBin, 'codex'))
      expect(run).not.toHaveBeenCalled()
    } finally {
      if (previousPrefix === undefined) delete process.env.PREFIX
      else process.env.PREFIX = previousPrefix
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
      rmSync(root, { recursive: true, force: true })
    }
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

describe('buildExternalProductSpawnInvocation', () => {
  it('Android 走登录 shell 的 exec 入口，参数按 argv 传递', () => {
    expect(
      buildExternalProductSpawnInvocation(
        'android',
        '/data/app/files/home/.local/bin/claude',
        ['--version'],
        { PREFIX: '/data/app/files/runtime/usr' },
      ),
    ).toEqual({
      executable: '/data/app/files/runtime/usr/bin/bash',
      args: [
        '-c',
        'exec "$@"',
        'beecodeai-external-product',
        '/data/app/files/home/.local/bin/claude',
        '--version',
      ],
    })
  })

  it('桌面端直接 exec，不额外包一层', () => {
    expect(
      buildExternalProductSpawnInvocation(
        'linux',
        '/home/user/.local/bin/codex',
        ['--version'],
        {},
      ),
    ).toEqual({ executable: '/home/user/.local/bin/codex', args: ['--version'] })
  })
})
