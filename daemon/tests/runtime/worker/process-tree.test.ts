import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import {
  interruptDescendantProcessGroups,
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

  it('interrupts only descendant POSIX process groups outside the worker group', () => {
    const signalGroupImpl = vi.fn()
    interruptDescendantProcessGroups({
      platform: 'darwin',
      rootPid: 100,
      rootProcessGroupId: 100,
      processTable: [
        { pid: 100, parentPid: 1, processGroupId: 100 },
        { pid: 101, parentPid: 100, processGroupId: 100 },
        { pid: 102, parentPid: 101, processGroupId: 102 },
        { pid: 103, parentPid: 102, processGroupId: 102 },
        { pid: 200, parentPid: 1, processGroupId: 200 },
      ],
      signalGroupImpl,
    })

    expect(signalGroupImpl).toHaveBeenCalledTimes(1)
    expect(signalGroupImpl).toHaveBeenCalledWith(102)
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
      ['--worker-host', '--', 'C:\\beecodeai.exe', '__internal', 'worker-gate'],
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
      ['--worker-host', '--', 'C:\\BeeCodeAI\\beecodeai.exe', '__internal', 'worker-gate'],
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
      ['--worker-host', '--', 'C:\\beecodeai.exe', '__internal', 'worker-gate'],
      expect.objectContaining({ detached: false }),
    )
  })

  it('prefers BEECODEAI_HOST_BINARY over the env-derived path', () => {
    const child = new FakeChild()
    const spawnImpl = vi.fn(() => child)
    spawnWorkerProcessTree('C:\\beecodeai.exe', ['__internal', 'worker-gate'], {
      platform: 'win32',
      cwd: 'C:\\Users\\test',
      env: {
        BEECODEAI_HOST_BINARY: 'C:\\custom\\host.exe',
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
    ).toThrow(/无法解析 Windows worker host/)
  })
})
