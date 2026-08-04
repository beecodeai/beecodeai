import { describe, expect, it, vi } from 'vitest'
import { DaemonModule } from '../../../../src/lib/sdk/modules/daemon.js'

describe('DaemonModule.resource', () => {
  it('does not request BTRFS collection by default', async () => {
    const post = vi.fn().mockResolvedValue({})
    const daemon = new DaemonModule({ post } as never)

    await daemon.resource()

    expect(post).toHaveBeenCalledWith('daemon/resource', { include_btrfs: false })
  })

  it('can explicitly request live BTRFS collection', async () => {
    const post = vi.fn().mockResolvedValue({})
    const daemon = new DaemonModule({ post } as never)

    await daemon.resource({ includeBtrfs: true })

    expect(post).toHaveBeenCalledWith('daemon/resource', { include_btrfs: true })
  })
})
