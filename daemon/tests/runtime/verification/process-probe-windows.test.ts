import { afterEach, describe, expect, it, vi } from 'vitest'

const { execFileSyncMock } = vi.hoisted(() => ({ execFileSyncMock: vi.fn() }))

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  return { ...actual, execFileSync: execFileSyncMock }
})

import { createRuntimeVerificationProcessObserver } from '../../../src/runtime/verification/process-probe'

afterEach(() => {
  execFileSyncMock.mockReset()
})

describe('Windows process probe PowerShell options', () => {
  it('hides the console window when reading the process tree', () => {
    execFileSyncMock.mockReturnValue('"ProcessId","ParentProcessId"\r\n"20","1"\r\n"21","20"\r\n')

    createRuntimeVerificationProcessObserver({ rootPid: 21, platform: 'win32' })

    expect(execFileSyncMock).toHaveBeenCalledWith(
      'powershell.exe',
      expect.arrayContaining(['-NoProfile']),
      expect.objectContaining({ windowsHide: true }),
    )
  })
})
