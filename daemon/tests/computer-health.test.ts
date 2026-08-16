import { describe, expect, it } from 'vitest'
import { createComputerHealthHandler } from '../src/handlers/computer'
import { SessionRegistry } from '../src/session/registry'

const ctx = { registry: new SessionRegistry({ idleTimeoutMs: 0 }), requestId: 'r1' }
describe('computer health', () => {
  it('returns only matching current identity', async () => {
    const handler = createComputerHealthHandler(
      () => ({
        valid: true,
        config: { computerId: 'c1', serverUrl: 'http://127.0.0.1:1' },
      }),
      '20260816051456-6a335a4155d9',
    )
    await expect(handler(ctx, { computerId: 'c1' })).resolves.toEqual({
      ok: true,
      computerId: 'c1',
      buildId: '20260816051456-6a335a4155d9',
    })
    await expect(handler(ctx, { computerId: 'other' })).rejects.toMatchObject({
      code: 'InvalidParams',
    })
    await expect(handler(ctx, { computerId: 'c1', extra: true } as never)).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('compares the original identity bytes without trimming', async () => {
    const handler = createComputerHealthHandler(() => ({
      valid: true,
      config: { computerId: ' c1 ', serverUrl: 'http://127.0.0.1:1' },
    }))
    await expect(handler(ctx, { computerId: ' c1 ' })).resolves.toEqual({
      ok: true,
      computerId: ' c1 ',
    })
    await expect(handler(ctx, { computerId: 'c1' })).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('fails closed while configuration is invalid', async () => {
    const handler = createComputerHealthHandler(() => ({ valid: false, issues: ['broken'] }))
    await expect(handler(ctx, { computerId: 'c1' })).rejects.toMatchObject({
      code: 'InvalidParams',
      data: { issues: ['broken'] },
    })
  })
})
