import { describe, expect, it } from 'vitest'
import { handleDaemonResource } from '../../src/handlers/daemon-resource'
import type { HandlerCtx } from '../../src/rpc'
import type { SessionRegistry } from '../../src/session/registry'

const ctx: HandlerCtx = { registry: {} as SessionRegistry, requestId: 'resource-strict' }

describe('daemon/runtime/resource inbound contract', () => {
  it('accepts and ignores future request fields', async () => {
    await expect(handleDaemonResource(ctx, { futureExtension: true })).resolves.toMatchObject({
      activeSessionCount: 0,
    })
  })
})
