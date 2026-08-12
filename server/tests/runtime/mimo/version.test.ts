import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockExecAsync = vi.hoisted(() => vi.fn())

vi.mock('node:child_process', () => ({ exec: vi.fn() }))
vi.mock('node:util', () => ({ promisify: () => mockExecAsync }))

import { getMimoVersion } from '../../../src/runtime/mimo/version'

describe('getMimoVersion', () => {
  beforeEach(() => vi.clearAllMocks())

  it('returns the installed mimo CLI version', async () => {
    mockExecAsync.mockResolvedValue({ stdout: '0.1.5\n', stderr: '' })

    await expect(getMimoVersion()).resolves.toBe('0.1.5')
    expect(mockExecAsync).toHaveBeenCalledWith('mimo --version')
  })

  it('returns undefined when mimo is unavailable', async () => {
    mockExecAsync.mockRejectedValue(new Error('command not found'))

    await expect(getMimoVersion()).resolves.toBeUndefined()
  })
})
