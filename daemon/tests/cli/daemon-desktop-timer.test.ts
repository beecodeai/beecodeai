import { execFileSync } from 'node:child_process'
import { decode } from '@toon-format/toon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ensureDesktopTimerActive } from '../../src/cli/daemon-platform-linux'
import { runWithJsonResponse } from './run-cli-test-helpers'

vi.mock('node:child_process', () => ({
  execSync: vi.fn(),
  execFileSync: vi.fn(),
  spawnSync: vi.fn(),
}))

const fsState = vi.hoisted(() => ({ hostUnitExists: false }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const hostPaths = new Set([
    '/etc/systemd/system/beecodeai-desktop-v6.timer',
    '/etc/systemd/system/beecodeai-desktop-v6.service',
  ])
  return {
    ...actual,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]) =>
      hostPaths.has(String(path)) ? fsState.hostUnitExists : actual.existsSync(path),
  }
})

// daemon start/restart 从二进制路径识别部署；测试用显式 mock 指向 v6 部署。
vi.mock('../../src/services/self-invocation', () => ({
  resolveSelfInvocation: () => ({
    executable: '/home/alice/.beecodeai-v6/bin/beecodeai',
    argsPrefix: [],
  }),
}))

afterEach(() => {
  fsState.hostUnitExists = false
  vi.mocked(execFileSync).mockClear()
})

describe('ensureDesktopTimerActive', () => {
  it('enables --now the host timer when unit and timer both exist', () => {
    const calls: string[][] = []
    const warnings: string[] = []
    expect(
      ensureDesktopTimerActive('v6', {
        exists: () => true,
        runSystemctl: (args) => calls.push(args),
        warn: (message) => warnings.push(message),
      }),
    ).toBe(true)
    expect(calls).toEqual([['enable', '--now', 'beecodeai-desktop-v6.timer']])
    expect(warnings).toEqual([])
  })

  it('warns and skips when the host unit/timer are missing', () => {
    let called = false
    const warnings: string[] = []
    expect(
      ensureDesktopTimerActive('v6', {
        exists: () => false,
        runSystemctl: () => {
          called = true
        },
        warn: (message) => warnings.push(message),
      }),
    ).toBe(false)
    expect(called).toBe(false)
    expect(warnings[0]).toContain('桌面端未安装，跳过')
  })
})

describe('daemon start/restart host timer lifecycle', () => {
  function systemctlEnableCalls(): string[][] {
    return vi
      .mocked(execFileSync)
      .mock.calls.flatMap(([command, args]) => {
        const argv = args as string[]
        if (command === 'systemctl') return [argv]
        if (command === 'sudo' && argv[0] === 'systemctl') return [argv.slice(1)]
        return []
      })
      .filter((args) => args[0] === 'enable')
  }

  it('starts the host timer after daemon start when the unit is installed', async () => {
    fsState.hostUnitExists = true
    const { result } = await runWithJsonResponse(['daemon', 'start'], {})

    expect(result.exitCode).toBe(0)
    expect(systemctlEnableCalls()).toEqual([['enable', '--now', 'beecodeai-desktop-v6.timer']])
    expect(result.stderr).not.toContain('host 未安装')
    expect(decode(result.stdout.trim())).toEqual({
      service: 'beecodeai-daemon-v6',
      active: true,
    })
  })

  it('starts the host timer after daemon restart when the unit is installed', async () => {
    fsState.hostUnitExists = true
    const { result } = await runWithJsonResponse(['daemon', 'restart'], {})

    expect(result.exitCode).toBe(0)
    expect(systemctlEnableCalls()).toEqual([['enable', '--now', 'beecodeai-desktop-v6.timer']])
  })

  it('warns but still succeeds when the host unit is missing', async () => {
    fsState.hostUnitExists = false
    const { result } = await runWithJsonResponse(['daemon', 'start'], {})

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toContain('桌面端未安装，跳过')
    expect(systemctlEnableCalls()).toEqual([])
  })
})
