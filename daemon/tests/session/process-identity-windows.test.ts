import { afterEach, describe, expect, it, vi } from 'vitest'

const { execFileSyncMock } = vi.hoisted(() => ({ execFileSyncMock: vi.fn() }))

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  return { ...actual, execFileSync: execFileSyncMock }
})

import { readSystemBootIdentity } from '../../src/session/message-store/process-identity'

const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
const originalSystemRoot = process.env.SystemRoot

afterEach(() => {
  execFileSyncMock.mockReset()
  Object.defineProperty(process, 'platform', platformDescriptor)
  if (originalSystemRoot === undefined) delete process.env.SystemRoot
  else process.env.SystemRoot = originalSystemRoot
})

describe('Windows process identity PowerShell options', () => {
  it('hides the console window when reading the boot identity', () => {
    execFileSyncMock.mockReturnValue('1787500000123\r\n')
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    process.env.SystemRoot = 'C:\\Windows'

    expect(readSystemBootIdentity()).toBe('windows:1787500000123')
    expect(execFileSyncMock).toHaveBeenCalledWith(
      expect.stringMatching(/powershell\.exe$/i),
      expect.arrayContaining(['-NoLogo']),
      expect.objectContaining({ windowsHide: true }),
    )
  })
})
