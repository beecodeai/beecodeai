import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import {
  interruptDescendantProcesses,
  type ProcessTableEntry,
  spawnWorkerProcessTree,
} from '../../../src/runtime/worker/process-tree'
import { buildLoginSeed } from '../../../src/services/login-shell'

class FakeChild extends EventEmitter {
  pid = 5312
  kill = vi.fn(() => true)
}

describe('Runtime Worker process tree', () => {
  it('creates a POSIX process group and signals the whole group', () => {
    const child = new FakeChild()
    const directKill = child.kill
    const spawnImpl = vi.fn(() => child)
    const killImpl = vi.fn()
    const managed = spawnWorkerProcessTree('/beecodeai', ['__internal', 'worker-gate'], {
      platform: 'darwin',
      cwd: '/Users/test',
      env: {},
      spawnImpl,
      killImpl,
    })

    expect(spawnImpl).toHaveBeenCalledWith(
      '/beecodeai',
      ['__internal', 'worker-gate'],
      expect.objectContaining({
        detached: true,
        env: expect.objectContaining({ BUN_FEATURE_FLAG_NO_ORPHANS: '1' }),
      }),
    )
    expect(managed.kill('SIGTERM')).toBe(true)
    expect(killImpl).toHaveBeenCalledWith(-5312, 'SIGTERM')
    expect(directKill).not.toHaveBeenCalled()
  })

  function table(entries: Array<[number, number, string?]>): ProcessTableEntry[] {
    return entries.map(([pid, parentPid, command = '']) => ({
      pid,
      parentPid,
      processGroupId: 100,
      command,
    }))
  }

  const isNativeAppServer = (entry: ProcessTableEntry) =>
    /^(?:\S*\/)?codex\s+.*\bapp-server\b/u.test(entry.command)

  it('interrupts descendant processes by pid and never signals the root itself', async () => {
    const signalProcessImpl = vi.fn()
    await interruptDescendantProcesses({
      platform: 'darwin',
      rootPid: 100,
      processTable: table([
        [100, 1],
        [101, 100],
        [102, 101],
        [200, 1],
      ]),
      signalProcessImpl,
      killGraceMs: 0,
    })

    expect(signalProcessImpl).toHaveBeenCalledTimes(2)
    expect(signalProcessImpl).toHaveBeenCalledWith(101, 'TERM')
    expect(signalProcessImpl).toHaveBeenCalledWith(102, 'TERM')
    expect(signalProcessImpl).not.toHaveBeenCalledWith(100, 'TERM')
  })

  it('keeps the native app-server and reaps tools at any depth (current shape)', async () => {
    const signalProcessImpl = vi.fn()
    await interruptDescendantProcesses({
      platform: 'darwin',
      rootPid: 100,
      rootParentPid: 200,
      preserveDescendant: isNativeAppServer,
      processTable: table([
        [100, 200, 'node /x/codex.js app-server --listen stdio://'], // wrapper
        [101, 100, '/vendor/codex app-server --listen stdio://'], // 原生 app-server：保留
        [102, 101, '/bin/bash -c sleep 60'], // shell / 工具
        [103, 102, 'sleep 60'], // sleep
      ]),
      signalProcessImpl,
      killGraceMs: 0,
    })

    expect(signalProcessImpl).toHaveBeenCalledTimes(2)
    expect(signalProcessImpl).toHaveBeenCalledWith(102, 'TERM')
    expect(signalProcessImpl).toHaveBeenCalledWith(103, 'TERM')
    expect(signalProcessImpl).not.toHaveBeenCalledWith(101, 'TERM')
    expect(signalProcessImpl).not.toHaveBeenCalledWith(100, 'TERM')
  })

  it('reaps direct-child tools when root itself is the app-server (exec shape)', async () => {
    const signalProcessImpl = vi.fn()
    await interruptDescendantProcesses({
      platform: 'darwin',
      rootPid: 100,
      preserveDescendant: isNativeAppServer,
      processTable: table([
        [100, 200, '/vendor/codex app-server --listen stdio://'], // root 就是 app-server
        [101, 100, '/bin/bash -c sleep 60'], // 工具是直接子进程
        [102, 101, 'sleep 60'],
      ]),
      signalProcessImpl,
      killGraceMs: 0,
    })

    expect(signalProcessImpl).toHaveBeenCalledWith(101, 'TERM')
    expect(signalProcessImpl).toHaveBeenCalledWith(102, 'TERM')
    expect(signalProcessImpl).not.toHaveBeenCalledWith(100, 'TERM')
  })

  it('reaps a middle launcher but keeps the app-server behind it', async () => {
    const signalProcessImpl = vi.fn()
    await interruptDescendantProcesses({
      platform: 'darwin',
      rootPid: 100,
      preserveDescendant: isNativeAppServer,
      processTable: table([
        [100, 200, 'node /x/codex.js app-server'],
        [101, 100, 'sh -c exec codex app-server'], // launcher
        [102, 101, '/vendor/codex app-server'],
        [103, 102, 'sleep 60'],
      ]),
      signalProcessImpl,
      killGraceMs: 0,
    })

    expect(signalProcessImpl).toHaveBeenCalledWith(101, 'TERM')
    expect(signalProcessImpl).toHaveBeenCalledWith(103, 'TERM')
    expect(signalProcessImpl).not.toHaveBeenCalledWith(102, 'TERM')
    expect(signalProcessImpl).not.toHaveBeenCalledWith(100, 'TERM')
  })

  it('reaps unmatched long-lived helpers under the app-server and warns when nothing matches', async () => {
    const signalProcessImpl = vi.fn()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await interruptDescendantProcesses({
        platform: 'darwin',
        rootPid: 100,
        preserveDescendant: isNativeAppServer,
        processTable: table([
          [100, 200, 'node /x/codex.js app-server'],
          [101, 100, 'codex app-server'],
          [104, 101, 'codex-code-mode-host'], // 长生命周期 helper，不匹配
          [102, 101, 'sleep 60'],
        ]),
        signalProcessImpl,
        killGraceMs: 0,
      })
      expect(signalProcessImpl).toHaveBeenCalledWith(104, 'TERM')
      expect(signalProcessImpl).toHaveBeenCalledWith(102, 'TERM')
      expect(signalProcessImpl).not.toHaveBeenCalledWith(101, 'TERM')
      expect(warn).not.toHaveBeenCalled()

      signalProcessImpl.mockClear()
      await interruptDescendantProcesses({
        platform: 'darwin',
        rootPid: 100,
        preserveDescendant: isNativeAppServer,
        processTable: table([
          [100, 200, 'node /x/unknown-wrapper'],
          [101, 100, 'some-helper'],
          [102, 101, 'sleep 60'],
        ]),
        signalProcessImpl,
        killGraceMs: 0,
      })
      expect(signalProcessImpl).toHaveBeenCalledWith(101, 'TERM')
      expect(signalProcessImpl).toHaveBeenCalledWith(102, 'TERM')
      expect(String(warn.mock.calls[0]?.[0])).toContain(
        'no descendant matched the preserved pattern; reclaiming 2 descendant(s)',
      )
    } finally {
      warn.mockRestore()
    }
  })

  it('ignores ESRCH but surfaces EPERM instead of silently swallowing it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const signalProcessImpl = vi.fn((pid: number) => {
      if (pid === 101) throw Object.assign(new Error('gone'), { code: 'ESRCH' })
      if (pid === 102) throw Object.assign(new Error('denied'), { code: 'EPERM' })
    })
    try {
      await interruptDescendantProcesses({
        platform: 'darwin',
        rootPid: 100,
        processTable: table([
          [100, 1],
          [101, 100],
          [102, 100],
        ]),
        signalProcessImpl,
        killGraceMs: 0,
      })
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]?.[0])).toContain('pid 102')
    } finally {
      warn.mockRestore()
    }
  })

  it('is a no-op on Windows where the native job host owns process cleanup', async () => {
    const signalProcessImpl = vi.fn()
    await interruptDescendantProcesses({
      platform: 'win32',
      rootPid: 100,
      processTable: table([
        [100, 1],
        [101, 100],
      ]),
      signalProcessImpl,
    })

    expect(signalProcessImpl).not.toHaveBeenCalled()
  })

  it('escalates survivors to SIGKILL after the grace period', async () => {
    const signalProcessImpl = vi.fn()
    const snapshots = [
      table([
        [100, 1],
        [101, 100],
        [102, 101],
      ]),
      table([
        [100, 1],
        [101, 100],
      ]),
    ]
    let reads = 0
    await interruptDescendantProcesses({
      platform: 'darwin',
      rootPid: 100,
      readProcessTableImpl: () => snapshots[Math.min(reads++, snapshots.length - 1)],
      signalProcessImpl,
      killGraceMs: 200,
      maxRounds: 1,
      sleepImpl: async () => {},
    })

    expect(signalProcessImpl).toHaveBeenCalledWith(101, 'TERM')
    expect(signalProcessImpl).toHaveBeenCalledWith(102, 'TERM')
    expect(signalProcessImpl).toHaveBeenCalledWith(101, 'KILL')
    expect(signalProcessImpl).not.toHaveBeenCalledWith(102, 'KILL')
    expect(signalProcessImpl).not.toHaveBeenCalledWith(100, 'KILL')
  })

  it('cleans a descendant that appears after the first round', async () => {
    const signalProcessImpl = vi.fn()
    const snapshots = [
      table([
        [100, 1],
        [101, 100],
      ]),
      table([[100, 1]]),
      table([
        [100, 1],
        [102, 100],
      ]),
      table([[100, 1]]),
    ]
    let reads = 0
    await interruptDescendantProcesses({
      platform: 'darwin',
      rootPid: 100,
      readProcessTableImpl: () => snapshots[Math.min(reads++, snapshots.length - 1)],
      signalProcessImpl,
      killGraceMs: 200,
      sleepImpl: async () => {},
    })

    expect(signalProcessImpl).toHaveBeenCalledWith(101, 'TERM')
    expect(signalProcessImpl).toHaveBeenCalledWith(102, 'TERM')
    expect(signalProcessImpl).not.toHaveBeenCalledWith(101, 'KILL')
    expect(signalProcessImpl).not.toHaveBeenCalledWith(102, 'KILL')
  })

  it('stops once every descendant has exited', async () => {
    const signalProcessImpl = vi.fn()
    const snapshots = [
      table([
        [100, 1],
        [101, 100],
      ]),
      table([[100, 1]]),
    ]
    let reads = 0
    await interruptDescendantProcesses({
      platform: 'darwin',
      rootPid: 100,
      readProcessTableImpl: () => snapshots[Math.min(reads++, snapshots.length - 1)],
      signalProcessImpl,
      killGraceMs: 200,
      sleepImpl: async () => {},
    })

    expect(signalProcessImpl).toHaveBeenCalledTimes(1)
    expect(signalProcessImpl).toHaveBeenCalledWith(101, 'TERM')
  })

  it('does not signal when the root no longer runs under its expected parent', async () => {
    const signalProcessImpl = vi.fn()
    await interruptDescendantProcesses({
      platform: 'darwin',
      rootPid: 100,
      rootParentPid: 200,
      processTable: table([
        [100, 1],
        [101, 100],
      ]),
      signalProcessImpl,
      killGraceMs: 0,
    })

    expect(signalProcessImpl).not.toHaveBeenCalled()
  })

  it('starts the worker gate under the native Windows job host', () => {
    const child = new FakeChild()
    const directKill = child.kill
    const spawnImpl = vi.fn(() => child)
    const managed = spawnWorkerProcessTree('C:\\beecodeai.exe', ['__internal', 'worker-gate'], {
      platform: 'win32',
      cwd: 'C:\\Users\\test',
      env: {},
      spawnImpl,
      killImpl: vi.fn(),
      hostPathExists: () => true,
    })

    expect(spawnImpl).toHaveBeenCalledWith(
      'C:\\beecodeai-desktop.exe',
      ['hold-worker', '--', 'C:\\beecodeai.exe', '__internal', 'worker-gate'],
      expect.objectContaining({ detached: false }),
    )
    expect(managed.kill('SIGKILL')).toBe(true)
    expect(directKill).toHaveBeenCalledWith('SIGKILL')
  })

  it('passes the exact Windows login seed through to the native worker host', () => {
    const child = new FakeChild()
    const spawnImpl = vi.fn(() => child)
    const seed = buildLoginSeed({
      platform: 'win32',
      sourceEnv: {
        localappdata: 'C:\\Users\\test\\AppData\\Local',
        systemroot: 'C:\\Windows',
        COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
        Path: 'C:\\Users\\test\\AppData\\Roaming\\npm;C:\\Windows\\System32',
        BEECODEAI_DIR: 'C:\\daemon-state',
        NODE_OPTIONS: '--require malicious.js',
      },
    })

    spawnWorkerProcessTree('C:\\BeeCodeAI\\beecodeai.exe', ['__internal', 'worker-gate'], {
      platform: 'win32',
      cwd: 'C:\\Users\\test',
      env: seed,
      spawnImpl,
      killImpl: vi.fn(),
      hostPathExists: () => true,
    })

    expect(spawnImpl).toHaveBeenCalledWith(
      'C:\\BeeCodeAI\\beecodeai-desktop.exe',
      ['hold-worker', '--', 'C:\\BeeCodeAI\\beecodeai.exe', '__internal', 'worker-gate'],
      expect.objectContaining({
        env: {
          LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local',
          SystemRoot: 'C:\\Windows',
          ComSpec: 'C:\\Windows\\System32\\cmd.exe',
          PATH: 'C:\\Users\\test\\AppData\\Roaming\\npm;C:\\Windows\\System32',
        },
      }),
    )
  })

  it('resolves the Velopack host from BEECODEAI_ENV + LOCALAPPDATA', () => {
    const child = new FakeChild()
    const spawnImpl = vi.fn(() => child)
    const checked: string[] = []
    spawnWorkerProcessTree('C:\\beecodeai.exe', ['__internal', 'worker-gate'], {
      platform: 'win32',
      cwd: 'C:\\Users\\test',
      env: { BEECODEAI_ENV: 'v6', LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local' },
      spawnImpl,
      killImpl: vi.fn(),
      hostPathExists: (path) => {
        checked.push(path)
        return true
      },
    })
    const expected =
      'C:\\Users\\test\\AppData\\Local\\BeeCodeAI-Desktop-v6\\current\\beecodeai-desktop.exe'
    expect(checked[0]).toBe(expected)
    expect(spawnImpl).toHaveBeenCalledWith(
      expected,
      ['hold-worker', '--', 'C:\\beecodeai.exe', '__internal', 'worker-gate'],
      expect.objectContaining({ detached: false }),
    )
  })

  it('prefers BEECODEAI_DESKTOP_BINARY over the env-derived path', () => {
    const child = new FakeChild()
    const spawnImpl = vi.fn(() => child)
    spawnWorkerProcessTree('C:\\beecodeai.exe', ['__internal', 'worker-gate'], {
      platform: 'win32',
      cwd: 'C:\\Users\\test',
      env: {
        BEECODEAI_DESKTOP_BINARY: 'C:\\custom\\host.exe',
        BEECODEAI_ENV: 'v6',
        LOCALAPPDATA: 'C:\\Local',
      },
      spawnImpl,
      killImpl: vi.fn(),
      hostPathExists: (path) => path === 'C:\\custom\\host.exe',
    })
    expect(spawnImpl).toHaveBeenCalledWith(
      'C:\\custom\\host.exe',
      expect.any(Array),
      expect.anything(),
    )
  })

  it('falls back to the legacy same-directory host and fails when none exists', () => {
    const child = new FakeChild()
    const spawnImpl = vi.fn(() => child)
    spawnWorkerProcessTree('C:\\BeeCodeAI\\beecodeai.exe', ['__internal', 'worker-gate'], {
      platform: 'win32',
      cwd: 'C:\\Users\\test',
      env: {},
      spawnImpl,
      killImpl: vi.fn(),
      hostPathExists: (path) => path === 'C:\\BeeCodeAI\\beecodeai-desktop.exe',
    })
    expect(spawnImpl).toHaveBeenCalledWith(
      'C:\\BeeCodeAI\\beecodeai-desktop.exe',
      expect.any(Array),
      expect.anything(),
    )
    expect(() =>
      spawnWorkerProcessTree('C:\\BeeCodeAI\\beecodeai.exe', ['__internal', 'worker-gate'], {
        platform: 'win32',
        cwd: 'C:\\Users\\test',
        env: {},
        spawnImpl: vi.fn(() => new FakeChild()),
        killImpl: vi.fn(),
        hostPathExists: () => false,
      }),
    ).toThrow(/无法解析 Windows 桌面端 worker 容器/)
  })
})
