import { describe, expect, it, vi } from 'vitest'
import { CodeBuddyModule } from '@/lib/sdk/modules/codebuddy.js'

describe('CodeBuddyModule', () => {
  it('uses the three Server RPCs with the computer routing identity', async () => {
    const post = vi.fn().mockResolvedValue({})
    const codebuddy = new CodeBuddyModule({ post } as never)
    const attemptId = '11111111-1111-4111-8111-111111111111'

    await codebuddy.authStart({
      computerId: 7,
      attemptId,
      environment: 'external',
    })
    await codebuddy.authStatus({ computerId: 7, attemptId })
    await codebuddy.authCancel({ computerId: 7, attemptId })

    expect(post).toHaveBeenNthCalledWith(
      1,
      'codebuddy/authStart',
      { computerId: 7, attemptId, environment: 'external' },
      25_000,
    )
    expect(post).toHaveBeenNthCalledWith(2, 'codebuddy/authStatus', {
      computerId: 7,
      attemptId,
    })
    expect(post).toHaveBeenNthCalledWith(3, 'codebuddy/authCancel', {
      computerId: 7,
      attemptId,
    })
  })
})
