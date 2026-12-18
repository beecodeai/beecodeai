import { describe, expect, it, vi } from 'vitest'
import { AntigravityModule } from '@/lib/sdk/modules/antigravity.js'

describe('AntigravityModule', () => {
  it('uses the four Server RPCs with the computer routing identity', async () => {
    const post = vi.fn().mockResolvedValue({})
    const antigravity = new AntigravityModule({ post } as never)
    const attemptId = '11111111-1111-4111-8111-111111111111'

    await antigravity.authStart({ computerId: 7, attemptId })
    await antigravity.authSubmitCode({ computerId: 7, attemptId, code: 'auth-code' })
    await antigravity.authCancel({ computerId: 7, attemptId })
    await antigravity.authLogout({ computerId: 7 })

    expect(post).toHaveBeenNthCalledWith(
      1,
      'antigravity/authStart',
      { computerId: 7, attemptId },
      25_000,
    )
    expect(post).toHaveBeenNthCalledWith(
      2,
      'antigravity/authSubmitCode',
      { computerId: 7, attemptId, code: 'auth-code' },
      120_000,
    )
    expect(post).toHaveBeenNthCalledWith(3, 'antigravity/authCancel', {
      computerId: 7,
      attemptId,
    })
    expect(post).toHaveBeenNthCalledWith(4, 'antigravity/authLogout', { computerId: 7 }, 25_000)
  })
})
