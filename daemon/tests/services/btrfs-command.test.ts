import { describe, expect, it, vi } from 'vitest'
import { createSudoBtrfsRunner } from '../../src/services/btrfs-command'

describe('sudo Btrfs command runner', () => {
  it('uses one fixed executable, locale and optional timeout for all Btrfs calls', async () => {
    const execute = vi.fn().mockResolvedValue({ stdout: 'ok', stderr: '' })
    const run = createSudoBtrfsRunner(execute)

    await expect(run(['filesystem', 'usage', '-b', '/data'], { timeoutMs: 1000 })).resolves.toEqual(
      {
        stdout: 'ok',
        stderr: '',
      },
    )
    expect(execute).toHaveBeenCalledWith(
      '/usr/bin/sudo',
      ['-n', '/usr/bin/btrfs', 'filesystem', 'usage', '-b', '/data'],
      {
        env: { LC_ALL: 'C', PATH: '/usr/sbin:/usr/bin:/sbin:/bin' },
        timeout: 1000,
        killSignal: 'SIGKILL',
      },
    )
  })
})
