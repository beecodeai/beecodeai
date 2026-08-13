import { describe, expect, it } from 'vitest'
import { handleDaemonResource } from '../../src/handlers/daemon-resource'
import type { HandlerCtx } from '../../src/rpc'
import type { SessionRegistry } from '../../src/session/registry'

const ctx: HandlerCtx = { registry: {} as SessionRegistry, requestId: 'resource-strict' }

describe('daemon/runtime/resource strict inbound contract', () => {
  it('rejects unknown fields before reading resource state', async () => {
    await expect(handleDaemonResource(ctx, { unexpected: true })).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })
})
