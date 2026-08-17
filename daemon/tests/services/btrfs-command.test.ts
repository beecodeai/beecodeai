import { describe, expect, it, vi } from 'vitest'
import { createBtrfsRunner } from '../../src/services/btrfs-command'

describe('Btrfs command runner', () => {
  it('uses the fixed executable, locale and optional timeout without sudo', async () => {
    const execute = vi.fn().mockResolvedValue({ stdout: 'ok', stderr: '' })
    const run = createBtrfsRunner(execute)

    await expect(run(['filesystem', 'usage', '-b', '/data'], { timeoutMs: 1000 })).resolves.toEqual(
      {
        stdout: 'ok',
        stderr: '',
      },
    )
    expect(execute).toHaveBeenCalledWith('/usr/bin/btrfs', ['filesystem', 'usage', '-b', '/data'], {
      env: { LC_ALL: 'C', PATH: '/usr/sbin:/usr/bin:/sbin:/bin' },
      timeout: 1000,
      killSignal: 'SIGKILL',
    })
  })
})
